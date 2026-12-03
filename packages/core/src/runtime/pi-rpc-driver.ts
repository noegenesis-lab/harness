import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process'
import type { DelegationSendMode } from '../domain/types.js'
import type {
  DelegationDriver,
  DelegationDriverSpawnRequest,
  DelegationSessionHandle,
} from '../services/delegation-ports.js'
import { LfLineSplitter } from './jsonl-stream-parser.js'

const MAX_STDERR_TAIL_BYTES = 4_096
const DEFAULT_RPC_ACK_TIMEOUT_MS = 15_000
const DEFAULT_CLOSE_GRACE_MS = 3_000

export interface PiRpcDriverOptions {
  /** Override `pi` binary path (or command prefix like `['node', 'fake-pi.mjs']` for tests). */
  readonly command?: readonly string[]
  readonly ackTimeoutMs?: number
  readonly closeGraceMs?: number
}

interface PendingRpcRequest {
  readonly command: string
  readonly resolve: (data: Record<string, unknown> | undefined) => void
  readonly reject: (error: Error) => void
  readonly timer: ReturnType<typeof setTimeout>
}

function extractAssistantText(message: unknown): { text: string; error?: string } {
  if (typeof message !== 'object' || message === null) return { text: '' }
  const obj = message as Record<string, unknown>
  let text = ''
  if (typeof obj.content === 'string') {
    text = obj.content
  } else if (Array.isArray(obj.content)) {
    const parts: string[] = []
    for (const block of obj.content) {
      if (typeof block !== 'object' || block === null) continue
      const b = block as Record<string, unknown>
      if (b.type === 'text' && typeof b.text === 'string') {
        parts.push(b.text)
      }
    }
    text = parts.join('')
  }
  const error =
    typeof obj.errorMessage === 'string' && obj.errorMessage.trim().length > 0
      ? obj.errorMessage
      : obj.stopReason === 'error'
        ? 'Pi assistant turn ended with stopReason="error"'
        : undefined
  return { text, ...(error === undefined ? {} : { error }) }
}

function appendTail(existing: string, chunk: string): string {
  const combined = existing + chunk
  if (combined.length <= MAX_STDERR_TAIL_BYTES) return combined
  return combined.slice(combined.length - MAX_STDERR_TAIL_BYTES)
}

function writeJsonLine(
  child: ChildProcessWithoutNullStreams,
  payload: Record<string, unknown>,
): void {
  if (!child.stdin.writable || child.killed) {
    throw new Error('Pi RPC stdin is not writable')
  }
  child.stdin.write(`${JSON.stringify(payload)}\n`)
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
 * Built-in DelegationDriver for Pi Coding Agent (`pi --mode rpc`).
 * Speaks Pi's strict LF-framed JSONL RPC protocol (`prompt`, `steer`, `follow_up`,
 * `abort`, `get_state`, and `agent_settled` settlement events).
 */
export class PiRpcDriver implements DelegationDriver {
  readonly harness = 'pi' as const

  constructor(private readonly options: PiRpcDriverOptions = {}) {}

  async spawn(request: DelegationDriverSpawnRequest): Promise<DelegationSessionHandle> {
    const baseCmd = this.options.command ?? ['pi']
    const bin = baseCmd[0]
    if (bin === undefined || bin.length === 0) {
      throw new Error('PiRpcDriver command must contain an executable')
    }
    const args: string[] = [...baseCmd.slice(1), '--mode', 'rpc']
    if (request.resumeSessionId !== undefined) {
      args.push('--session', request.resumeSessionId)
    }
    if (request.model !== undefined) {
      args.push('--model', request.model)
    }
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

    const ackTimeoutMs = this.options.ackTimeoutMs ?? DEFAULT_RPC_ACK_TIMEOUT_MS
    const closeGraceMs = this.options.closeGraceMs ?? DEFAULT_CLOSE_GRACE_MS

    let reqSeq = 0
    let stderrTail = ''
    let remoteSessionId: string | undefined = request.resumeSessionId
    let running = false
    let settleEpoch = 0
    let closed = false
    let lastAssistantText = ''
    let lastAssistantError: string | undefined
    let lastRetryError: string | undefined
    const pendingRequests = new Map<string, PendingRpcRequest>()

    const rejectAllPending = (reason: string) => {
      for (const [id, pending] of pendingRequests.entries()) {
        clearTimeout(pending.timer)
        pendingRequests.delete(id)
        pending.reject(new Error(reason))
      }
    }

    const sendRpc = (
      type: string,
      fields: Record<string, unknown> = {},
    ): Promise<Record<string, unknown> | undefined> => {
      reqSeq += 1
      const id = `noema-${reqSeq}`
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingRequests.delete(id)
          reject(new Error(`Pi RPC command "${type}" timed out after ${ackTimeoutMs}ms`))
        }, ackTimeoutMs)
        timer.unref?.()

        pendingRequests.set(id, { command: type, resolve, reject, timer })
        try {
          writeJsonLine(child, { id, type, ...fields })
        } catch (error: unknown) {
          clearTimeout(timer)
          pendingRequests.delete(id)
          reject(error instanceof Error ? error : new Error(String(error)))
        }
      })
    }

    const handleRecord = (rawLine: string) => {
      let record: Record<string, unknown>
      try {
        const parsed = JSON.parse(rawLine)
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return
        record = parsed as Record<string, unknown>
      } catch {
        return
      }

      if (record.type === 'response') {
        const id = typeof record.id === 'string' ? record.id : undefined
        if (id !== undefined) {
          const pending = pendingRequests.get(id)
          if (pending !== undefined) {
            clearTimeout(pending.timer)
            pendingRequests.delete(id)
            if (record.success === true) {
              const data =
                typeof record.data === 'object' && record.data !== null
                  ? (record.data as Record<string, unknown>)
                  : undefined
              pending.resolve(data)
            } else {
              const errMsg =
                typeof record.error === 'string'
                  ? record.error
                  : `Pi RPC command "${pending.command}" failed`
              pending.reject(new Error(errMsg))
            }
          }
        }
        return
      }

      switch (record.type) {
        case 'agent_start':
          running = true
          break
        case 'message_end': {
          const msg = record.message as Record<string, unknown> | undefined
          if (msg?.role === 'assistant') {
            const extracted = extractAssistantText(msg)
            if (extracted.text.length > 0) {
              lastAssistantText = extracted.text
            }
            if (extracted.error !== undefined) {
              lastAssistantError = extracted.error
            }
          }
          break
        }
        case 'tool_execution_start': {
          const toolName = typeof record.toolName === 'string' ? record.toolName : 'tool'
          request.onProgress?.(`Running tool: ${toolName}`)
          break
        }
        case 'auto_retry_end': {
          if (record.success === false && typeof record.finalError === 'string') {
            lastRetryError = record.finalError
          }
          break
        }
        case 'agent_settled': {
          running = false
          settleEpoch += 1
          const aborted = record.aborted === true
          const error = lastAssistantError ?? lastRetryError
          const text = lastAssistantText
          lastAssistantText = ''
          lastAssistantError = undefined
          lastRetryError = undefined
          request.onTurnSettled({
            ok: !aborted && error === undefined,
            text,
            aborted,
            ...(error === undefined ? {} : { error }),
            ...(remoteSessionId === undefined ? {} : { remoteSessionId }),
          })
          break
        }
      }
    }

    const splitter = new LfLineSplitter(handleRecord)
    child.stdout.on('data', (chunk: Buffer) => splitter.push(chunk))
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      stderrTail = appendTail(stderrTail, chunk)
    })

    const exitPromise = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
      let settled = false
      const finish = (code: number | null, signal: string | null) => {
        if (settled) return
        settled = true
        splitter.flush()
        rejectAllPending(
          `Pi RPC process exited (code=${code ?? 'null'}, signal=${signal ?? 'none'})`,
        )
        if (!closed) {
          request.onExit(code, signal, stderrTail)
        }
        resolve({ code, signal })
      }
      child.on('error', (error: Error) => {
        stderrTail = appendTail(stderrTail, `\n${error.message}`)
        finish(null, null)
      })
      child.on('close', (code, signal) => {
        finish(code, signal)
      })
    })

    // Query initial session metadata via `get_state` (RPC mode does not emit a session header).
    try {
      const state = await sendRpc('get_state')
      const sid = typeof state?.sessionId === 'string' ? state.sessionId : undefined
      if (sid !== undefined && sid.length > 0) {
        remoteSessionId = sid
        request.onSessionId(sid)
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
        if (closed) {
          throw new Error('Pi RPC session is closed')
        }
        if (running) {
          if (mode === 'steer') {
            await sendRpc('steer', { message })
            return
          }
          await sendRpc('follow_up', { message })
          return
        }

        const epochBefore = settleEpoch
        const data = await sendRpc('prompt', { message })
        if (data?.disposition === 'handled') {
          if (settleEpoch === epochBefore) {
            settleEpoch += 1
            running = false
            request.onTurnSettled({
              ok: true,
              text: lastAssistantText,
              ...(remoteSessionId === undefined ? {} : { remoteSessionId }),
            })
            lastAssistantText = ''
          }
          return
        }
        if (settleEpoch === epochBefore) {
          running = true
        }
      },

      async abort(): Promise<void> {
        if (closed) return
        await sendRpc('abort')
      },

      async close(): Promise<void> {
        if (closed) return
        closed = true
        rejectAllPending('Pi RPC session closed')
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
