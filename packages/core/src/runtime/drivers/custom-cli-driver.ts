import type { DelegationSendMode } from '../../domain/types.js'
import type {
  DelegationDriver,
  DelegationDriverSpawnRequest,
  DelegationSessionHandle,
} from '../../services/delegation-ports.js'
import { StdioChildSession } from '../stdio/child-session.js'
import { JsonlTransport } from '../stdio/jsonl-transport.js'

const DEFAULT_CLOSE_GRACE_MS = 2_000

function renderTemplateCommand(
  template: readonly string[],
  vars: { readonly prompt: string; readonly sessionId?: string },
): { readonly args: string[]; readonly usedPromptPlaceholder: boolean } {
  let usedPromptPlaceholder = false
  const args: string[] = []
  for (const part of template) {
    if (part.includes('{{prompt}}')) {
      usedPromptPlaceholder = true
    }
    args.push(
      part.replaceAll('{{prompt}}', vars.prompt).replaceAll('{{sessionId}}', vars.sessionId ?? ''),
    )
  }
  return { args, usedPromptPlaceholder }
}

/**
 * Generic `custom` DelegationDriver supporting arbitrary external agent CLIs or scripts:
 * - `jsonl` (default): long-lived bidirectional stdin/stdout NDJSON worker.
 * - `oneshot`: invokes the command template once per turn (`{{prompt}}`, `{{sessionId}}`
 *   placeholders, or passes prompt on stdin if `{{prompt}}` is absent).
 */
export class CustomCliDriver implements DelegationDriver {
  readonly harness = 'custom' as const

  async spawn(request: DelegationDriverSpawnRequest): Promise<DelegationSessionHandle> {
    const command = request.customCommand
    if (command === undefined || command.length === 0 || !command[0]) {
      throw new Error('CustomCliDriver requires a non-empty customCommand')
    }
    const protocol = request.customProtocol ?? 'jsonl'
    if (protocol === 'oneshot') {
      return this.createOneshotHandle(command, request)
    }
    return this.spawnJsonlHandle(command, request)
  }

  private spawnJsonlHandle(
    command: readonly string[],
    request: DelegationDriverSpawnRequest,
  ): DelegationSessionHandle {
    const bin = command[0]
    if (bin === undefined || bin.length === 0) {
      throw new Error('CustomCliDriver requires a non-empty command executable')
    }
    const args = [...command.slice(1), ...(request.extraArgs ?? [])]

    let remoteSessionId = request.resumeSessionId
    let transport!: JsonlTransport
    const session = new StdioChildSession({
      bin,
      args,
      cwd: request.cwd,
      env: {
        ...process.env,
        ...(request.env ?? {}),
        ...(request.resumeSessionId === undefined
          ? {}
          : { NOEMA_DELEGATION_RESUME_SESSION_ID: request.resumeSessionId }),
        ...(request.model === undefined ? {} : { NOEMA_DELEGATION_MODEL: request.model }),
      },
      onStdoutChunk: (chunk) => transport.push(chunk),
      onExit: ({ code, signal, stderrTail, expectedClose }) => {
        transport.flush()
        if (!expectedClose) {
          request.onExit(code, signal, stderrTail)
        }
      },
    })

    transport = new JsonlTransport(session, 'Custom JSONL worker', (record) => {
      if (
        record.type === 'session' &&
        typeof record.sessionId === 'string' &&
        record.sessionId.length > 0
      ) {
        remoteSessionId = record.sessionId
        request.onSessionId(record.sessionId)
        return
      }
      if (record.type === 'progress' && typeof record.summary === 'string') {
        request.onProgress?.(record.summary)
        return
      }
      if (record.type === 'result') {
        if (typeof record.sessionId === 'string' && record.sessionId.length > 0) {
          remoteSessionId = record.sessionId
          request.onSessionId(record.sessionId)
        }
        const text = typeof record.text === 'string' ? record.text : ''
        const error = typeof record.error === 'string' ? record.error : undefined
        const aborted = record.aborted === true
        const ok = typeof record.ok === 'boolean' ? record.ok : error === undefined && !aborted
        request.onTurnSettled({
          ok,
          text,
          ...(aborted ? { aborted: true } : {}),
          ...(error === undefined ? {} : { error }),
          ...(remoteSessionId === undefined ? {} : { remoteSessionId }),
        })
      }
    })

    return {
      get remoteSessionId() {
        return remoteSessionId
      },

      async send(message: string, mode: DelegationSendMode = 'prompt'): Promise<void> {
        if (session.closed) throw new Error('Custom JSONL worker is closed')
        transport.send({ type: 'prompt', message, mode })
      },

      async abort(): Promise<void> {
        if (session.closed) return
        transport.trySend({ type: 'abort' })
      },

      async close(): Promise<void> {
        if (session.closed) return
        transport.trySend({ type: 'close' })
        await session.gracefulClose(DEFAULT_CLOSE_GRACE_MS)
      },
    }
  }

  private createOneshotHandle(
    command: readonly string[],
    request: DelegationDriverSpawnRequest,
  ): DelegationSessionHandle {
    let remoteSessionId = request.resumeSessionId
    let activeSession: StdioChildSession | undefined
    let abortedActive = false
    let closed = false

    return {
      get remoteSessionId() {
        return remoteSessionId
      },

      async send(message: string, _mode: DelegationSendMode = 'prompt'): Promise<void> {
        if (closed) throw new Error('Custom oneshot worker is closed')
        if (activeSession !== undefined) {
          throw new Error('Custom oneshot worker already has a turn in progress')
        }

        const rendered = renderTemplateCommand(command, {
          prompt: message,
          ...(remoteSessionId === undefined ? {} : { sessionId: remoteSessionId }),
        })
        const bin = rendered.args[0]
        if (bin === undefined || bin.length === 0) {
          throw new Error('CustomCliDriver requires a non-empty command executable')
        }
        const args = [...rendered.args.slice(1), ...(request.extraArgs ?? [])]

        abortedActive = false
        const outChunks: Buffer[] = []
        const turnSession = new StdioChildSession({
          bin,
          args,
          cwd: request.cwd,
          env: {
            ...process.env,
            ...(request.env ?? {}),
            ...(remoteSessionId === undefined
              ? {}
              : { NOEMA_DELEGATION_RESUME_SESSION_ID: remoteSessionId }),
            ...(request.model === undefined ? {} : { NOEMA_DELEGATION_MODEL: request.model }),
          },
          onStdoutChunk: (chunk) => outChunks.push(chunk),
          onExit: ({ code, signal, stderrTail }) => {
            if (activeSession === turnSession) {
              activeSession = undefined
            }
            if (closed) return

            const rawStdout = Buffer.concat(outChunks).toString('utf8').trim()
            let text = rawStdout
            let ok = !abortedActive && code === 0
            let error: string | undefined = abortedActive
              ? 'Turn aborted by parent'
              : code === 0
                ? undefined
                : `Command exited with code=${code ?? 'null'} signal=${signal ?? 'none'}${stderrTail.trim() ? `: ${stderrTail.trim()}` : ''}`

            if (rawStdout.startsWith('{') && rawStdout.endsWith('}')) {
              try {
                const parsed = JSON.parse(rawStdout) as Record<string, unknown>
                if (typeof parsed.sessionId === 'string' && parsed.sessionId.length > 0) {
                  remoteSessionId = parsed.sessionId
                  request.onSessionId(parsed.sessionId)
                }
                if (typeof parsed.text === 'string') text = parsed.text
                if (typeof parsed.ok === 'boolean') ok = parsed.ok && !abortedActive
                if (typeof parsed.error === 'string') error = parsed.error
              } catch {
                // Treat non-JSON braces as ordinary stdout text.
              }
            }

            request.onTurnSettled({
              ok,
              text,
              ...(abortedActive ? { aborted: true } : {}),
              ...(error === undefined ? {} : { error }),
              ...(remoteSessionId === undefined ? {} : { remoteSessionId }),
            })
          },
        })

        activeSession = turnSession
        if (!rendered.usedPromptPlaceholder) {
          try {
            turnSession.writeRaw(message, 'Custom oneshot worker')
          } catch {
            // Process may have failed immediately; exit handler reports failure.
          }
        }
        turnSession.endStdin()
      },

      async abort(): Promise<void> {
        if (activeSession !== undefined) {
          abortedActive = true
          activeSession.kill('SIGTERM')
        }
      },

      async close(): Promise<void> {
        closed = true
        const current = activeSession
        activeSession = undefined
        if (current !== undefined) {
          await current.forceTerminate(DEFAULT_CLOSE_GRACE_MS)
        }
      },
    }
  }
}
