import type { DelegationSendMode } from '../../domain/types.js'
import type {
  DelegationDriver,
  DelegationDriverSpawnRequest,
  DelegationSessionHandle,
} from '../../services/delegation-ports.js'
import { StdioChildSession } from '../stdio/child-session.js'
import { JsonlTransport } from '../stdio/jsonl-transport.js'
import { PendingRequests, settleAckResponse } from '../stdio/pending-requests.js'
import { buildTurnMetrics } from './turn-metrics.js'

const DEFAULT_RPC_ACK_TIMEOUT_MS = 15_000
const DEFAULT_CLOSE_GRACE_MS = 1_000

export interface PiRpcDriverOptions {
  /** Override `pi` binary path (or command prefix like `['node', 'fake-pi.mjs']` for tests). */
  readonly command?: readonly string[]
  readonly ackTimeoutMs?: number
  readonly closeGraceMs?: number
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

    const ackTimeoutMs = this.options.ackTimeoutMs ?? DEFAULT_RPC_ACK_TIMEOUT_MS
    const closeGraceMs = this.options.closeGraceMs ?? DEFAULT_CLOSE_GRACE_MS

    let reqSeq = 0
    let remoteSessionId: string | undefined = request.resumeSessionId
    let running = false
    let settleEpoch = 0
    let lastAssistantText = ''
    let lastAssistantError: string | undefined
    let lastRetryError: string | undefined
    let turnStartedAt: number | undefined
    let turnToolCalls = 0
    let turnInputTokens = 0
    let turnOutputTokens = 0
    let turnCacheTokens = 0
    let turnCostUsd = 0
    let sawInputTokens = false
    let sawOutputTokens = false
    let sawCacheTokens = false
    let sawCostUsd = false
    let lastModel: string | undefined
    const pending = new PendingRequests<string, Record<string, unknown> | undefined>()

    const resetTurnTelemetry = () => {
      turnStartedAt = undefined
      turnToolCalls = 0
      turnInputTokens = 0
      turnOutputTokens = 0
      turnCacheTokens = 0
      turnCostUsd = 0
      sawInputTokens = false
      sawOutputTokens = false
      sawCacheTokens = false
      sawCostUsd = false
      lastModel = undefined
    }

    const collectTurnMetrics = () => {
      const usage: Record<string, unknown> = {}
      if (sawInputTokens) usage.inputTokens = turnInputTokens
      if (sawOutputTokens) usage.outputTokens = turnOutputTokens
      if (sawCacheTokens) usage.cacheTokens = turnCacheTokens
      if (sawCostUsd) usage.costUsd = turnCostUsd
      return buildTurnMetrics({
        durationMs: turnStartedAt === undefined ? undefined : Date.now() - turnStartedAt,
        usage: Object.keys(usage).length > 0 ? usage : undefined,
        toolCallCount: turnToolCalls,
        model: lastModel ?? request.model,
      })
    }

    let transport!: JsonlTransport
    const session = new StdioChildSession({
      bin,
      args,
      cwd: request.cwd,
      env: { ...process.env, ...(request.env ?? {}) },
      onStdoutChunk: (chunk) => transport.push(chunk),
      onExit: ({ code, signal, stderrTail, expectedClose }) => {
        transport.flush()
        pending.rejectAll(
          `Pi RPC process exited (code=${code ?? 'null'}, signal=${signal ?? 'none'})`,
        )
        if (!expectedClose) {
          request.onExit(code, signal, stderrTail)
        }
      },
    })

    transport = new JsonlTransport(session, 'Pi RPC', (record) => {
      if (record.type === 'response') {
        settleAckResponse(pending, record, 'Pi RPC command')
        return
      }

      switch (record.type) {
        case 'agent_start':
          running = true
          if (turnStartedAt === undefined) turnStartedAt = Date.now()
          break
        case 'message_end': {
          const msg = record.message as Record<string, unknown> | undefined
          if (msg?.role === 'assistant') {
            const extracted = extractAssistantText(msg)
            if (extracted.text.length > 0) lastAssistantText = extracted.text
            if (extracted.error !== undefined) lastAssistantError = extracted.error
            if (typeof msg.model === 'string' && msg.model.trim().length > 0) {
              lastModel = msg.model
            }
            const parsedUsage = buildTurnMetrics({ usage: msg.usage })
            if (parsedUsage?.inputTokens !== undefined) {
              turnInputTokens += parsedUsage.inputTokens
              sawInputTokens = true
            }
            if (parsedUsage?.outputTokens !== undefined) {
              turnOutputTokens += parsedUsage.outputTokens
              sawOutputTokens = true
            }
            if (parsedUsage?.cacheTokens !== undefined) {
              turnCacheTokens += parsedUsage.cacheTokens
              sawCacheTokens = true
            }
            if (parsedUsage?.costUsd !== undefined) {
              turnCostUsd += parsedUsage.costUsd
              sawCostUsd = true
            }
          }
          break
        }
        case 'tool_execution_start': {
          turnToolCalls += 1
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
          const metrics = collectTurnMetrics()
          lastAssistantText = ''
          lastAssistantError = undefined
          lastRetryError = undefined
          resetTurnTelemetry()
          request.onTurnSettled({
            ok: !aborted && error === undefined,
            text,
            aborted,
            ...(error === undefined ? {} : { error }),
            ...(remoteSessionId === undefined ? {} : { remoteSessionId }),
            ...(metrics === undefined ? {} : { metrics }),
          })
          break
        }
      }
    })

    const sendRpc = (
      type: string,
      fields: Record<string, unknown> = {},
    ): Promise<Record<string, unknown> | undefined> => {
      reqSeq += 1
      const id = `noema-${reqSeq}`
      return pending.register(
        id,
        type,
        {
          timeoutMs: ackTimeoutMs,
          timeoutMessage: `Pi RPC command "${type}" timed out after ${ackTimeoutMs}ms`,
        },
        () => transport.send({ id, type, ...fields }),
      )
    }

    // Query initial session metadata via `get_state` (RPC mode omits a session header).
    try {
      const state = await sendRpc('get_state')
      const sid = typeof state?.sessionId === 'string' ? state.sessionId : undefined
      if (sid !== undefined && sid.length > 0) {
        remoteSessionId = sid
        request.onSessionId(sid)
      }
    } catch (error: unknown) {
      await session.forceTerminate()
      throw error
    }

    return {
      get remoteSessionId() {
        return remoteSessionId
      },

      async send(message: string, mode: DelegationSendMode = 'prompt'): Promise<void> {
        if (session.closed) throw new Error('Pi RPC session is closed')
        if (running) {
          await sendRpc(mode === 'steer' ? 'steer' : 'follow_up', { message })
          return
        }

        const epochBefore = settleEpoch
        if (turnStartedAt === undefined) turnStartedAt = Date.now()
        const data = await sendRpc('prompt', { message })
        if (data?.disposition === 'handled') {
          if (settleEpoch === epochBefore) {
            settleEpoch += 1
            running = false
            const metrics = collectTurnMetrics()
            resetTurnTelemetry()
            request.onTurnSettled({
              ok: true,
              text: lastAssistantText,
              ...(remoteSessionId === undefined ? {} : { remoteSessionId }),
              ...(metrics === undefined ? {} : { metrics }),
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
        if (session.closed) return
        await sendRpc('abort')
      },

      async close(): Promise<void> {
        if (session.closed) return
        session.markClosing()
        pending.rejectAll('Pi RPC session closed')
        await session.gracefulClose(closeGraceMs)
      },
    }
  }
}
