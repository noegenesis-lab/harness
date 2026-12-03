import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process'
import type { DelegationSendMode } from '../domain/types.js'
import type {
  DelegationDriver,
  DelegationDriverSpawnRequest,
  DelegationSessionHandle,
} from '../services/delegation-ports.js'
import { LfLineSplitter } from './jsonl-stream-parser.js'

const MAX_STDERR_TAIL_BYTES = 4_096
const DEFAULT_CLOSE_GRACE_MS = 2_000

function appendTail(existing: string, chunk: string): string {
  const combined = existing + chunk
  if (combined.length <= MAX_STDERR_TAIL_BYTES) return combined
  return combined.slice(combined.length - MAX_STDERR_TAIL_BYTES)
}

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
    const replaced = part
      .replaceAll('{{prompt}}', vars.prompt)
      .replaceAll('{{sessionId}}', vars.sessionId ?? '')
    args.push(replaced)
  }
  return { args, usedPromptPlaceholder }
}

/**
 * Generic `custom` DelegationDriver supporting arbitrary external agent CLIs or scripts:
 * - `jsonl` (default): long-lived bidirectional stdin/stdout NDJSON worker.
 *   Stdin writes: `{"type":"prompt","message":"...","mode":"..."}`, `{"type":"abort"}`, `{"type":"close"}`.
 *   Stdout reads: `{"type":"session","sessionId":"..."}`, `{"type":"progress","summary":"..."}`,
 *   `{"type":"result","text":"...","ok":true,"error?":"...","aborted?":false,"sessionId?":"..."}`.
 * - `oneshot`: invokes the command template once per turn (`{{prompt}}`, `{{sessionId}}` placeholders,
 *   or passes prompt on stdin if `{{prompt}}` is absent), extracting JSON `{ text, sessionId?, ok?, error? }`
 *   or plain stdout text on exit.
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
    const child = spawn(bin, args, {
      cwd: request.cwd,
      env: {
        ...process.env,
        ...(request.env ?? {}),
        ...(request.resumeSessionId === undefined
          ? {}
          : { NOEMA_DELEGATION_RESUME_SESSION_ID: request.resumeSessionId }),
        ...(request.model === undefined ? {} : { NOEMA_DELEGATION_MODEL: request.model }),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    child.stdin.on('error', () => {
      // Prevent unhandled EPIPE if the child exits mid-write.
    })

    let remoteSessionId = request.resumeSessionId
    let stderrTail = ''
    let closed = false

    const splitter = new LfLineSplitter((line) => {
      let record: Record<string, unknown>
      try {
        const parsed = JSON.parse(line)
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return
        record = parsed as Record<string, unknown>
      } catch {
        return
      }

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

    child.stdout.on('data', (chunk: Buffer) => splitter.push(chunk))
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      stderrTail = appendTail(stderrTail, chunk)
    })

    const exitPromise = new Promise<void>((resolve) => {
      let settled = false
      const finish = (code: number | null, signal: string | null) => {
        if (settled) return
        settled = true
        splitter.flush()
        if (!closed) {
          request.onExit(code, signal, stderrTail)
        }
        resolve()
      }
      child.on('error', (error: Error) => {
        stderrTail = appendTail(stderrTail, `\n${error.message}`)
        finish(null, null)
      })
      child.on('close', (code, signal) => finish(code, signal))
    })

    const writeLine = (obj: Record<string, unknown>) => {
      if (!child.stdin.writable || child.killed) {
        throw new Error('Custom JSONL worker stdin is not writable')
      }
      child.stdin.write(`${JSON.stringify(obj)}\n`)
    }

    return {
      get remoteSessionId() {
        return remoteSessionId
      },

      async send(message: string, mode: DelegationSendMode = 'prompt'): Promise<void> {
        if (closed) throw new Error('Custom JSONL worker is closed')
        writeLine({ type: 'prompt', message, mode })
      },

      async abort(): Promise<void> {
        if (closed) return
        try {
          writeLine({ type: 'abort' })
        } catch {
          // Ignore if process already closed stdin.
        }
      },

      async close(): Promise<void> {
        if (closed) return
        closed = true
        try {
          writeLine({ type: 'close' })
          child.stdin.end()
        } catch {
          // Ignore already-closed stdin.
        }
        const killTimer = setTimeout(() => {
          child.kill('SIGTERM')
          const hardTimer = setTimeout(() => {
            child.kill('SIGKILL')
          }, 1_000)
          hardTimer.unref?.()
        }, DEFAULT_CLOSE_GRACE_MS)
        killTimer.unref?.()
        await exitPromise
        clearTimeout(killTimer)
      },
    }
  }

  private createOneshotHandle(
    command: readonly string[],
    request: DelegationDriverSpawnRequest,
  ): DelegationSessionHandle {
    let remoteSessionId = request.resumeSessionId
    let activeChild: ChildProcessWithoutNullStreams | undefined
    let activeExitPromise: Promise<void> | undefined
    let abortedActive = false
    let closed = false

    return {
      get remoteSessionId() {
        return remoteSessionId
      },

      async send(message: string, _mode: DelegationSendMode = 'prompt'): Promise<void> {
        if (closed) throw new Error('Custom oneshot worker is closed')
        if (activeChild !== undefined) {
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
        const child = spawn(bin, args, {
          cwd: request.cwd,
          env: {
            ...process.env,
            ...(request.env ?? {}),
            ...(remoteSessionId === undefined
              ? {}
              : { NOEMA_DELEGATION_RESUME_SESSION_ID: remoteSessionId }),
            ...(request.model === undefined ? {} : { NOEMA_DELEGATION_MODEL: request.model }),
          },
          stdio: ['pipe', 'pipe', 'pipe'],
        })
        child.stdin.on('error', () => {
          // Prevent unhandled EPIPE if command fails to start or exits before consuming stdin.
        })
        activeChild = child

        if (!rendered.usedPromptPlaceholder) {
          child.stdin.write(message)
        }
        child.stdin.end()

        const outChunks: Buffer[] = []
        let stderrTail = ''
        child.stdout.on('data', (chunk: Buffer) => outChunks.push(chunk))
        child.stderr.setEncoding('utf8')
        child.stderr.on('data', (chunk: string) => {
          stderrTail = appendTail(stderrTail, chunk)
        })

        let resolveExit: (() => void) | undefined
        const exitPromise = new Promise<void>((resolve) => {
          resolveExit = resolve
        })
        activeExitPromise = exitPromise

        let settled = false
        const finishTurn = (code: number | null, signal: string | null) => {
          if (settled) return
          settled = true
          if (activeChild === child) {
            activeChild = undefined
          }
          if (activeExitPromise === exitPromise) {
            activeExitPromise = undefined
          }
          resolveExit?.()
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
              if (typeof parsed.text === 'string') {
                text = parsed.text
              }
              if (typeof parsed.ok === 'boolean') {
                ok = parsed.ok && !abortedActive
              }
              if (typeof parsed.error === 'string') {
                error = parsed.error
              }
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
        }

        child.on('error', (err: Error) => {
          stderrTail = appendTail(stderrTail, `\n${err.message}`)
          finishTurn(null, null)
        })
        child.on('close', (code, signal) => finishTurn(code, signal))
      },

      async abort(): Promise<void> {
        if (activeChild !== undefined) {
          abortedActive = true
          try {
            activeChild.kill('SIGTERM')
          } catch {
            // Ignore already exited child.
          }
        }
      },

      async close(): Promise<void> {
        closed = true
        const child = activeChild
        const exitPromise = activeExitPromise
        activeChild = undefined
        activeExitPromise = undefined
        if (child !== undefined) {
          try {
            child.kill('SIGTERM')
          } catch {
            // Ignore already exited child.
          }
          if (exitPromise !== undefined) {
            const hardTimer = setTimeout(() => {
              try {
                child.kill('SIGKILL')
              } catch {
                // Ignore.
              }
            }, DEFAULT_CLOSE_GRACE_MS)
            hardTimer.unref?.()
            try {
              await exitPromise
            } finally {
              clearTimeout(hardTimer)
            }
          }
        }
      },
    }
  }
}
