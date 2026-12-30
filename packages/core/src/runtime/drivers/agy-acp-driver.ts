import type { DelegationSendMode } from '../../domain/types.js'
import type {
  DelegationDriver,
  DelegationDriverSpawnRequest,
  DelegationSessionHandle,
} from '../../services/delegation-ports.js'
import { StdioChildSession } from '../stdio/child-session.js'
import { JsonlTransport } from '../stdio/jsonl-transport.js'
import { PendingRequests } from '../stdio/pending-requests.js'
import { buildTurnMetrics } from './turn-metrics.js'

const DEFAULT_HANDSHAKE_TIMEOUT_MS = 20_000
const DEFAULT_CLOSE_GRACE_MS = 1_000
const DEFAULT_CLOSE_RPC_TIMEOUT_MS = 500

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

interface ActivePromptState {
  readonly id: number
  readonly startedAt: number
  readonly textParts: string[]
  readonly seenToolCallIds: Set<string>
  toolCallCount: number
}

function extractTextFromAcpContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.map(extractTextFromAcpContent).join('')
  }
  if (typeof content === 'object' && content !== null) {
    const obj = content as Record<string, unknown>
    if (obj.type === 'text' && typeof obj.text === 'string') return obj.text
    if (typeof obj.text === 'string') return obj.text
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

  const preferred =
    policy === 'allow'
      ? (options.find((o) => o.kind === 'allow_once') ??
        options.find((o) => o.kind === 'allow_always') ??
        options.find((o) => typeof o.kind === 'string' && o.kind.startsWith('allow')))
      : (options.find((o) => o.kind === 'reject_once') ??
        options.find((o) => typeof o.kind === 'string' && o.kind.startsWith('reject')))

  const optionId =
    typeof preferred?.optionId === 'string'
      ? preferred.optionId
      : typeof preferred?.id === 'string'
        ? preferred.id
        : undefined
  if (optionId !== undefined) {
    return { outcome: 'selected', optionId }
  }
  return { outcome: 'cancelled' }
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
    const args: string[] = [...baseCmd.slice(1), ...(request.extraArgs ?? [])]

    const handshakeTimeoutMs = this.options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS
    const closeGraceMs = this.options.closeGraceMs ?? DEFAULT_CLOSE_GRACE_MS
    const permissionPolicy = this.options.permissionPolicy ?? 'reject'

    let rpcId = 0
    let remoteSessionId: string | undefined = request.resumeSessionId
    let activePrompt: ActivePromptState | undefined
    const pending = new PendingRequests<number, Record<string, unknown>>()
    const queuedPrompts: string[] = []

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
          `ACP process exited (code=${code ?? 'null'}, signal=${signal ?? 'none'})${stderrTail.trim() ? `: ${stderrTail.trim()}` : ''}`,
        )
        if (!expectedClose) {
          request.onExit(code, signal, stderrTail)
        }
      },
    })

    const callRpc = (
      method: string,
      params: Record<string, unknown>,
      timeoutMs = handshakeTimeoutMs,
    ): Promise<Record<string, unknown>> => {
      rpcId += 1
      const id = rpcId
      return pending.register(
        id,
        method,
        {
          timeoutMs,
          timeoutMessage: `ACP "${method}" timed out after ${timeoutMs}ms`,
        },
        () => transport.send({ jsonrpc: '2.0', id, method, params }),
      )
    }

    const startNextPrompt = (message: string) => {
      if (remoteSessionId === undefined) {
        throw new Error('ACP sessionId is not initialized')
      }
      rpcId += 1
      const id = rpcId
      activePrompt = {
        id,
        startedAt: Date.now(),
        textParts: [],
        seenToolCallIds: new Set(),
        toolCallCount: 0,
      }
      transport.send({
        jsonrpc: '2.0',
        id,
        method: 'session/prompt',
        params: {
          sessionId: remoteSessionId,
          prompt: [{ type: 'text', text: message }],
        },
      })
    }

    transport = new JsonlTransport(session, 'ACP', (msg) => {
      // 1. Server-initiated JSON-RPC request
      if (msg.id !== undefined && typeof msg.method === 'string') {
        if (msg.method === 'session/request_permission') {
          const outcome = selectPermissionOutcome(
            msg.params as Record<string, unknown> | undefined,
            permissionPolicy,
          )
          transport.trySend({ jsonrpc: '2.0', id: msg.id, result: { outcome } })
          return
        }
        transport.trySend({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32601, message: `Client does not implement "${msg.method}"` },
        })
        return
      }

      // 2. JSON-RPC notification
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
            if (activePrompt !== undefined) {
              const callId =
                typeof update?.toolCallId === 'string' && update.toolCallId.length > 0
                  ? update.toolCallId
                  : undefined
              if (callId !== undefined) {
                if (!activePrompt.seenToolCallIds.has(callId)) {
                  activePrompt.seenToolCallIds.add(callId)
                  activePrompt.toolCallCount += 1
                }
              } else if (kind === 'tool_call') {
                activePrompt.toolCallCount += 1
              }
            }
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

      // 3. JSON-RPC response
      if (typeof msg.id === 'number') {
        if (activePrompt !== undefined && activePrompt.id === msg.id) {
          const finished = activePrompt
          activePrompt = undefined
          const text = finished.textParts.join('')
          const hasQueuedTurns = !session.closed && queuedPrompts.length > 0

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
              ...(() => {
                const metrics = buildTurnMetrics({
                  durationMs: Date.now() - finished.startedAt,
                  toolCallCount: finished.toolCallCount,
                  model: request.model,
                })
                return metrics === undefined ? {} : { metrics }
              })(),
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
            const metrics = buildTurnMetrics({
              durationMs: Date.now() - finished.startedAt,
              usage:
                result.usage ??
                (typeof result.costUsd === 'number' ? { costUsd: result.costUsd } : undefined),
              toolCallCount: finished.toolCallCount,
              model: result.model ?? request.model,
            })
            request.onTurnSettled({
              ok,
              text: fallbackText,
              aborted,
              hasQueuedTurns,
              ...(!ok && !aborted ? { error: `ACP stopReason="${stopReason}"` } : {}),
              ...(remoteSessionId === undefined ? {} : { remoteSessionId }),
              ...(metrics === undefined ? {} : { metrics }),
            })
          }

          if (!session.closed && queuedPrompts.length > 0) {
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

        if (typeof msg.error === 'object' && msg.error !== null) {
          const errObj = msg.error as { code?: unknown; message?: unknown }
          const label = pending.getLabel(msg.id) ?? 'request'
          const err = new Error(
            typeof errObj.message === 'string' ? errObj.message : `ACP "${label}" failed`,
          ) as Error & { code?: number }
          if (typeof errObj.code === 'number') err.code = errObj.code
          pending.reject(msg.id, err)
        } else {
          const result =
            typeof msg.result === 'object' && msg.result !== null
              ? (msg.result as Record<string, unknown>)
              : {}
          pending.resolve(msg.id, result)
        }
      }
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
        }).catch(() => {})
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
        if (session.closed) throw new Error('ACP session is closed')
        if (activePrompt !== undefined) {
          if (mode === 'steer' && remoteSessionId !== undefined) {
            transport.send({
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
        if (session.closed || remoteSessionId === undefined) return
        transport.send({
          jsonrpc: '2.0',
          method: 'session/cancel',
          params: { sessionId: remoteSessionId },
        })
      },

      async close(): Promise<void> {
        if (session.closed) return
        queuedPrompts.length = 0
        session.expectExit()
        if (remoteSessionId !== undefined) {
          await callRpc(
            'session/close',
            { sessionId: remoteSessionId },
            DEFAULT_CLOSE_RPC_TIMEOUT_MS,
          ).catch(() => {})
        }
        session.markClosing()
        pending.rejectAll('ACP session closed')
        await session.gracefulClose(closeGraceMs)
      },
    }
  }
}
