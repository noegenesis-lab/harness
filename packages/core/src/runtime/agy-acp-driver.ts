import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process'
import type { DelegationSendMode } from '../domain/types.js'
import type {
  DelegationDriver,
  DelegationDriverSpawnRequest,
  DelegationSessionHandle,
} from '../services/delegation-ports.js'
import { LfLineSplitter } from './jsonl-stream-parser.js'

const MAX_STDERR_TAIL_BYTES = 4_096
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 20_000
const DEFAULT_CLOSE_GRACE_MS = 3_000

export interface AgyAcpDriverOptions {
  /** Override `agy acp --stdio` command (e.g. `['node', 'fake-acp.mjs']` for tests). */
  readonly command?: readonly string[]
  /**
   * How to respond if the ACP server sends `session/request_permission` while unattended.
   * Defaults to `'reject'` (fail-closed, never hangs); set `'allow'` or pass
   * `--dangerously-skip-permissions` in `extraArgs` for unattended auto-approval.
   */
  readonly permissionPolicy?: 'allow' | 'reject'
  readonly handshakeTimeoutMs?: number
  readonly closeGraceMs?: number
}

interface PendingJsonRpcCall {
  readonly method: string
  readonly resolve: (result: Record<string, unknown>) => void
  readonly reject: (error: Error & { code?: number }) => void
  readonly timer: ReturnType<typeof setTimeout>
}

interface ActivePromptState {
  readonly id: number
  textParts: string[]
}

function appendTail(existing: string, chunk: string): string {
  const combined = existing + chunk
  if (combined.length <= MAX_STDERR_TAIL_BYTES) return combined
  return combined.slice(combined.length - MAX_STDERR_TAIL_BYTES)
}

function writeJsonRpc(
  child: ChildProcessWithoutNullStreams,
  message: Record<string, unknown>,
): void {
  if (!child.stdin.writable || child.killed) {
    throw new Error('ACP stdin is not writable')
  }
  child.stdin.write(`${JSON.stringify(message)}\n`)
}

function extractTextFromAcpContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.map(extractTextFromAcpContent).join('')
  }
  if (typeof content === 'object' && content !== null) {
    const obj = content as Record<string, unknown>
    if (obj.type === 'text' && typeof obj.text === 'string') {
      return obj.text
    }
    if (typeof obj.text === 'string') {
      return obj.text
    }
  }
  return ''
}

function selectPermissionOutcome(
  params: Record<string, unknown> | undefined,
  policy: 'allow' | 'reject',
): Record<string, unknown> {
  const rawOptions = Array.isArray(params?.options) ? params.options : []
  const options = rawOptions.filter(
    (opt): opt is Record<string, unknown> => typeof opt === 'object' && opt !== null,
  )

  if (policy === 'allow') {
    const preferred =
      options.find((o) => o.kind === 'allow_once') ??
      options.find((o) => o.kind === 'allow_always') ??
      options.find((o) => typeof o.kind === 'string' && o.kind.startsWith('allow'))
    const optionId =
      typeof preferred?.optionId === 'string'
        ? preferred.optionId
        : typeof preferred?.id === 'string'
          ? preferred.id
          : undefined
    if (optionId !== undefined) {
      return { outcome: 'selected', optionId }
    }
  } else {
    const rejectOpt =
      options.find((o) => o.kind === 'reject_once') ??
      options.find((o) => typeof o.kind === 'string' && o.kind.startsWith('reject'))
    const optionId =
      typeof rejectOpt?.optionId === 'string'
        ? rejectOpt.optionId
        : typeof rejectOpt?.id === 'string'
          ? rejectOpt.id
          : undefined
    if (optionId !== undefined) {
      return { outcome: 'selected', optionId }
    }
  }

  return { outcome: 'cancelled' }
}

async function forceTerminateChild(
  child: ChildProcessWithoutNullStreams,
  exitPromise: Promise<unknown>,
  graceMs = 1_500,
): Promise<void> {
  try {
    child.kill('SIGTERM')
  } catch {
    // Process may already have exited.
  }
  const hardTimer = setTimeout(() => {
    try {
      child.kill('SIGKILL')
    } catch {
      // Ignore.
    }
  }, graceMs)
  hardTimer.unref?.()
  try {
    await exitPromise.catch(() => {})
  } finally {
    clearTimeout(hardTimer)
  }
}

/**
 * Built-in DelegationDriver for Google Antigravity CLI over standard ACP JSON-RPC 2.0
 * (`agy acp --stdio`). Supports multi-turn `session/prompt`, `session/resume` / `session/load`,
 * `session/cancel`, `session/close`, and streaming `session/update` progress/chunks.
 */
export class AgyAcpDriver implements DelegationDriver {
  readonly harness = 'agy' as const

  constructor(private readonly options: AgyAcpDriverOptions = {}) {}

  async spawn(request: DelegationDriverSpawnRequest): Promise<DelegationSessionHandle> {
    const baseCmd = this.options.command ?? ['agy', 'acp', '--stdio']
    const bin = baseCmd[0]
    if (bin === undefined || bin.length === 0) {
      throw new Error('AgyAcpDriver command must contain an executable')
    }
    const args: string[] = [...baseCmd.slice(1)]
    if (request.extraArgs !== undefined && request.extraArgs.length > 0) {
      args.push(...request.extraArgs)
    }

    const child = spawn(bin, args, {
      cwd: request.cwd,
      env: { ...process.env, ...(request.env ?? {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    child.stdin.on('error', () => {
      // Prevent unhandled EPIPE if the child exits mid-write.
    })

    const handshakeTimeoutMs = this.options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS
    const closeGraceMs = this.options.closeGraceMs ?? DEFAULT_CLOSE_GRACE_MS
    const permissionPolicy = this.options.permissionPolicy ?? 'reject'

    let rpcId = 0
    let stderrTail = ''
    let remoteSessionId: string | undefined = request.resumeSessionId
    let closed = false
    let activePrompt: ActivePromptState | undefined
    const pendingCalls = new Map<number, PendingJsonRpcCall>()
    const queuedPrompts: string[] = []

    const rejectAllPending = (reason: string) => {
      for (const [id, pending] of pendingCalls.entries()) {
        clearTimeout(pending.timer)
        pendingCalls.delete(id)
        pending.reject(new Error(reason))
      }
    }

    const callRpc = (
      method: string,
      params: Record<string, unknown>,
      timeoutMs = handshakeTimeoutMs,
    ): Promise<Record<string, unknown>> => {
      rpcId += 1
      const id = rpcId
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingCalls.delete(id)
          reject(new Error(`ACP "${method}" timed out after ${timeoutMs}ms`))
        }, timeoutMs)
        timer.unref?.()

        pendingCalls.set(id, { method, resolve, reject, timer })
        try {
          writeJsonRpc(child, { jsonrpc: '2.0', id, method, params })
        } catch (error: unknown) {
          clearTimeout(timer)
          pendingCalls.delete(id)
          reject(error instanceof Error ? error : new Error(String(error)))
        }
      })
    }

    const startNextPrompt = (message: string) => {
      if (remoteSessionId === undefined) {
        throw new Error('ACP sessionId is not initialized')
      }
      rpcId += 1
      const id = rpcId
      activePrompt = { id, textParts: [] }
      writeJsonRpc(child, {
        jsonrpc: '2.0',
        id,
        method: 'session/prompt',
        params: {
          sessionId: remoteSessionId,
          prompt: [{ type: 'text', text: message }],
        },
      })
    }

    const handleRecord = (rawLine: string) => {
      let msg: Record<string, unknown>
      try {
        const parsed = JSON.parse(rawLine)
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return
        msg = parsed as Record<string, unknown>
      } catch {
        return
      }

      // 1. Server-initiated JSON-RPC request (has both `id` and `method`)
      if (msg.id !== undefined && typeof msg.method === 'string') {
        if (msg.method === 'session/request_permission') {
          const outcome = selectPermissionOutcome(
            msg.params as Record<string, unknown> | undefined,
            permissionPolicy,
          )
          try {
            writeJsonRpc(child, { jsonrpc: '2.0', id: msg.id, result: { outcome } })
          } catch {
            // Ignore write errors if closing.
          }
          return
        }
        try {
          writeJsonRpc(child, {
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32601, message: `Client does not implement "${msg.method}"` },
          })
        } catch {
          // Ignore write errors if closing.
        }
        return
      }

      // 2. JSON-RPC notification (has `method`, no `id`)
      if (typeof msg.method === 'string') {
        if (msg.method === 'session/update') {
          const params = msg.params as Record<string, unknown> | undefined
          const update = (params?.update ?? params) as Record<string, unknown> | undefined
          const kind =
            typeof update?.sessionUpdate === 'string'
              ? update.sessionUpdate
              : typeof update?.type === 'string'
                ? update.type
                : undefined

          if (kind === 'agent_message_chunk' || kind === 'agent_message') {
            const text = extractTextFromAcpContent(update?.content ?? update?.text)
            if (text.length > 0 && activePrompt !== undefined) {
              activePrompt.textParts.push(text)
            }
          } else if (kind === 'tool_call' || kind === 'tool_call_update') {
            const title =
              typeof update?.title === 'string'
                ? update.title
                : typeof update?.toolName === 'string'
                  ? update.toolName
                  : 'tool'
            request.onProgress?.(`Running tool: ${title}`)
          }
        }
        return
      }

      // 3. JSON-RPC response (matches either an active `session/prompt` or a control call)
      if (typeof msg.id === 'number') {
        if (activePrompt !== undefined && activePrompt.id === msg.id) {
          const finished = activePrompt
          activePrompt = undefined
          const text = finished.textParts.join('')
          const hasQueuedTurns = !closed && queuedPrompts.length > 0

          if (typeof msg.error === 'object' && msg.error !== null) {
            const errObj = msg.error as { message?: unknown }
            const errMsg =
              typeof errObj.message === 'string' ? errObj.message : 'ACP session/prompt failed'
            request.onTurnSettled({
              ok: false,
              text,
              error: errMsg,
              hasQueuedTurns,
              ...(remoteSessionId === undefined ? {} : { remoteSessionId }),
            })
          } else {
            const result = (msg.result ?? {}) as Record<string, unknown>
            const stopReason =
              typeof result.stopReason === 'string' ? result.stopReason : 'end_turn'
            const aborted = stopReason === 'cancelled'
            const ok = !aborted && stopReason !== 'refusal'
            const fallbackText =
              text.length > 0
                ? text
                : extractTextFromAcpContent(result.content ?? result.response ?? '')
            request.onTurnSettled({
              ok,
              text: fallbackText,
              aborted,
              hasQueuedTurns,
              ...(!ok && !aborted ? { error: `ACP stopReason="${stopReason}"` } : {}),
              ...(remoteSessionId === undefined ? {} : { remoteSessionId }),
            })
          }

          if (!closed && queuedPrompts.length > 0) {
            const nextMsg = queuedPrompts.shift()
            if (nextMsg !== undefined) {
              try {
                startNextPrompt(nextMsg)
              } catch (error: unknown) {
                request.onTurnSettled({
                  ok: false,
                  text: '',
                  error: error instanceof Error ? error.message : String(error),
                  ...(remoteSessionId === undefined ? {} : { remoteSessionId }),
                })
              }
            }
          }
          return
        }

        const pending = pendingCalls.get(msg.id)
        if (pending !== undefined) {
          clearTimeout(pending.timer)
          pendingCalls.delete(msg.id)
          if (typeof msg.error === 'object' && msg.error !== null) {
            const errObj = msg.error as { code?: unknown; message?: unknown }
            const err = new Error(
              typeof errObj.message === 'string'
                ? errObj.message
                : `ACP "${pending.method}" failed`,
            ) as Error & { code?: number }
            if (typeof errObj.code === 'number') {
              err.code = errObj.code
            }
            pending.reject(err)
          } else {
            const result =
              typeof msg.result === 'object' && msg.result !== null
                ? (msg.result as Record<string, unknown>)
                : {}
            pending.resolve(result)
          }
        }
      }
    }

    const splitter = new LfLineSplitter(handleRecord)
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
        rejectAllPending(
          `ACP process exited (code=${code ?? 'null'}, signal=${signal ?? 'none'})${stderrTail.trim() ? `: ${stderrTail.trim()}` : ''}`,
        )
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

    try {
      await callRpc('initialize', {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: 'noema-harness', version: '0.1.0' },
      })

      if (request.resumeSessionId !== undefined) {
        try {
          const resumed = await callRpc('session/resume', {
            sessionId: request.resumeSessionId,
            cwd: request.cwd,
            mcpServers: [],
          })
          const sid =
            typeof resumed.sessionId === 'string'
              ? resumed.sessionId
              : typeof resumed.session_id === 'string'
                ? resumed.session_id
                : request.resumeSessionId
          remoteSessionId = sid
          request.onSessionId(sid)
        } catch (resumeErr: unknown) {
          const code = (resumeErr as { code?: number })?.code
          if (code === -32601) {
            const loaded = await callRpc('session/load', {
              sessionId: request.resumeSessionId,
              cwd: request.cwd,
              mcpServers: [],
            })
            const sid =
              typeof loaded.sessionId === 'string' ? loaded.sessionId : request.resumeSessionId
            remoteSessionId = sid
            request.onSessionId(sid)
          } else {
            throw resumeErr
          }
        }
      } else {
        const created = await callRpc('session/new', {
          cwd: request.cwd,
          mcpServers: [],
        })
        const sid =
          typeof created.sessionId === 'string'
            ? created.sessionId
            : typeof created.session_id === 'string'
              ? created.session_id
              : undefined
        if (sid === undefined || sid.length === 0) {
          throw new Error('ACP session/new returned no sessionId')
        }
        remoteSessionId = sid
        request.onSessionId(sid)
      }

      if (request.model !== undefined && remoteSessionId !== undefined) {
        await callRpc('session/set_model', {
          sessionId: remoteSessionId,
          modelId: request.model,
        }).catch(() => {
          // Optional capability; ignore if the server uses a different model switch method.
        })
      }
    } catch (error: unknown) {
      closed = true
      await forceTerminateChild(child, exitPromise)
      throw error
    }

    return {
      get remoteSessionId() {
        return remoteSessionId
      },

      async send(message: string, mode: DelegationSendMode = 'prompt'): Promise<void> {
        if (closed) throw new Error('ACP session is closed')
        if (activePrompt !== undefined) {
          if (mode === 'steer' && remoteSessionId !== undefined) {
            writeJsonRpc(child, {
              jsonrpc: '2.0',
              method: 'session/cancel',
              params: { sessionId: remoteSessionId },
            })
          }
          queuedPrompts.push(message)
          return
        }
        startNextPrompt(message)
      },

      async abort(): Promise<void> {
        if (closed || remoteSessionId === undefined) return
        writeJsonRpc(child, {
          jsonrpc: '2.0',
          method: 'session/cancel',
          params: { sessionId: remoteSessionId },
        })
      },

      async close(): Promise<void> {
        if (closed) return
        closed = true
        queuedPrompts.length = 0
        if (remoteSessionId !== undefined) {
          await callRpc('session/close', { sessionId: remoteSessionId }, 2_000).catch(() => {})
        }
        rejectAllPending('ACP session closed')
        try {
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
        }, closeGraceMs)
        killTimer.unref?.()
        await exitPromise
        clearTimeout(killTimer)
      },
    }
  }
}
