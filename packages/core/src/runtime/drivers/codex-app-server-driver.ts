import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { DelegationSendMode } from '../../domain/types.js'
import type {
  DelegationDriver,
  DelegationDriverSpawnRequest,
  DelegationSessionHandle,
  DelegationTurnResult,
} from '../../services/delegation-ports.js'
import { StdioChildSession } from '../stdio/child-session.js'
import { JsonlTransport } from '../stdio/jsonl-transport.js'
import { PendingRequests } from '../stdio/pending-requests.js'
import { buildTurnMetrics } from './turn-metrics.js'

const DEFAULT_REQUEST_TIMEOUT_MS = 20_000
const DEFAULT_CLOSE_GRACE_MS = 1_000

function readPackageVersion(): string {
  try {
    let dir = dirname(fileURLToPath(import.meta.url))
    for (let depth = 0; depth < 8; depth++) {
      const candidate = join(dir, 'package.json')
      if (existsSync(candidate)) {
        const pkg = JSON.parse(readFileSync(candidate, 'utf8')) as { version?: unknown }
        if (typeof pkg.version === 'string' && pkg.version.length > 0) {
          return pkg.version
        }
        break
      }
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  } catch {
    // Fall back when package.json is unavailable in bundled or synthetic environments.
  }
  return '0.0.0'
}

const CLIENT_VERSION = readPackageVersion()

export interface CodexAppServerDriverOptions {
  /** Override `codex app-server` command (e.g. `['node', 'fake-codex.mjs']` for tests). */
  readonly command?: readonly string[]
  readonly requestTimeoutMs?: number
  readonly closeGraceMs?: number
}

interface AgentItem {
  readonly type: string
  readonly text?: string
  readonly phase?: string
}

interface CodexTurn {
  readonly id: string
  readonly status: string
  readonly items?: readonly AgentItem[]
  readonly error?: { readonly message: string } | null
  readonly usage?: Readonly<Record<string, unknown>>
  readonly model?: string
}

interface CodexNotification {
  readonly threadId: string
  readonly turnId?: string
  readonly turn?: CodexTurn
  readonly item?: AgentItem
}

interface CodexRpcResult {
  readonly thread?: { readonly id: string }
  readonly turn?: CodexTurn
}

interface ActiveTurnState {
  id?: string
  readonly startedAt: number
  toolCallCount: number
  readonly messages: string[]
  readonly early: Array<readonly [string, CodexNotification]>
}

function buildUnattendedServerReply(id: number | string, method: string): Record<string, unknown> {
  switch (method) {
    case 'item/commandExecution/requestApproval':
    case 'item/fileChange/requestApproval':
      return { jsonrpc: '2.0', id, result: { decision: 'decline' } }
    case 'item/permissions/requestApproval':
      return { jsonrpc: '2.0', id, result: { permissions: {}, scope: 'turn' } }
    case 'mcpServer/elicitation/request':
      return { jsonrpc: '2.0', id, result: { action: 'decline', content: null, _meta: null } }
    default:
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Unsupported unattended request: ${method}` },
      }
  }
}

/**
 * Built-in DelegationDriver for OpenAI Codex CLI over stdio JSON-RPC 2.0 (`codex app-server`).
 * Uses one app-server subprocess per delegation with `thread/start`, `thread/resume`,
 * `turn/start`, `turn/steer`, and `turn/interrupt`. Control RPCs have bounded deadlines while
 * model turns run without artificial caps; interactive approval requests fail closed (`decline`).
 */
export class CodexAppServerDriver implements DelegationDriver {
  readonly harness = 'codex' as const

  constructor(private readonly options: CodexAppServerDriverOptions = {}) {}

  async spawn(request: DelegationDriverSpawnRequest): Promise<DelegationSessionHandle> {
    const baseCmd = this.options.command ?? ['codex', 'app-server']
    const bin = baseCmd[0]
    if (bin === undefined || bin.length === 0) {
      throw new Error('CodexAppServerDriver command must contain an executable')
    }
    const args: string[] = [...baseCmd.slice(1), ...(request.extraArgs ?? [])]

    const requestTimeoutMs = this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    const closeGraceMs = this.options.closeGraceMs ?? DEFAULT_CLOSE_GRACE_MS

    let ready = false
    let sequence = 0
    let threadId = ''
    const pending = new PendingRequests<number, CodexRpcResult>()
    const queue: string[] = []
    let active: ActiveTurnState | undefined

    let transport!: JsonlTransport
    const session = new StdioChildSession({
      bin,
      args,
      cwd: request.cwd,
      env: { ...process.env, ...(request.env ?? {}) },
      onStdoutChunk: (chunk) => transport.push(chunk),
      onExit: ({ code, signal, stderrTail, expectedClose }) => {
        transport.flush()
        queue.length = 0
        active = undefined
        pending.rejectAll(
          `Codex app-server exited (code=${code ?? 'null'}, signal=${signal ?? 'none'})${stderrTail.trim() ? `: ${stderrTail.trim()}` : ''}`,
        )
        if (ready && !expectedClose) {
          request.onExit(code, signal, stderrTail)
        }
      },
    })

    const call = (method: string, params: Record<string, unknown>): Promise<CodexRpcResult> => {
      const id = ++sequence
      return pending.register(
        id,
        method,
        {
          timeoutMs: requestTimeoutMs,
          timeoutMessage: `Codex "${method}" timed out after ${requestTimeoutMs}ms`,
          // A timed-out control call (especially turn/start) leaves protocol state uncertain.
          onTimeout: () => session.kill('SIGKILL'),
        },
        () => transport.send({ jsonrpc: '2.0', id, method, params }),
      )
    }

    const drainNextQueued = () => {
      if (session.closed || active !== undefined) return
      const next = queue.shift()
      if (next === undefined) return
      void startTurn(next).catch((error: unknown) => {
        settle({
          ok: false,
          text: '',
          error: error instanceof Error ? error.message : String(error),
        })
      })
    }

    const settle = (result: DelegationTurnResult) => {
      active = undefined
      if (session.closed) return
      const hasQueuedTurns = queue.length > 0
      request.onTurnSettled({
        ...result,
        remoteSessionId: threadId,
        hasQueuedTurns,
      })
      drainNextQueued()
    }

    const notify = (method: string, params: CodexNotification) => {
      const current = active
      if (current === undefined || params.threadId !== threadId) return
      if (method !== 'turn/completed' && method !== 'item/completed') return
      // A turn/start response and completion notification can arrive in the same stdout chunk.
      if (current.id === undefined) {
        current.early.push([method, params])
        return
      }
      if (method === 'item/completed') {
        if (params.turnId !== current.id) return
        const item = params.item
        if (item?.type === 'agentMessage' && typeof item.text === 'string') {
          if (item.phase === 'commentary') request.onProgress?.(item.text)
          else current.messages.push(item.text)
        } else if (
          item?.type === 'commandExecution' ||
          item?.type === 'fileChange' ||
          item?.type === 'mcpToolCall' ||
          item?.type === 'toolCall'
        ) {
          current.toolCallCount += 1
        }
        return
      }
      const turn = params.turn
      if (turn?.id !== current.id) return
      const text =
        current.messages.join('\n') ||
        (turn.items ?? [])
          .filter(
            (item) =>
              item.type === 'agentMessage' &&
              item.phase !== 'commentary' &&
              typeof item.text === 'string',
          )
          .map((item) => item.text ?? '')
          .join('\n')
      const ok = turn.status === 'completed'
      const aborted = turn.status === 'interrupted'
      const metrics = buildTurnMetrics({
        durationMs: Date.now() - current.startedAt,
        usage: turn.usage,
        toolCallCount: current.toolCallCount,
        model: turn.model ?? request.model,
      })
      settle({
        ok,
        text,
        aborted,
        ...(!ok && !aborted ? { error: turn.error?.message ?? `Codex turn ${turn.status}` } : {}),
        ...(metrics === undefined ? {} : { metrics }),
      })
    }

    const startTurn = async (text: string) => {
      const turnState: ActiveTurnState = {
        startedAt: Date.now(),
        toolCallCount: 0,
        messages: [],
        early: [],
      }
      active = turnState
      try {
        const { turn } = await call('turn/start', {
          threadId,
          input: [{ type: 'text', text, text_elements: [] }],
        })
        if (!turn?.id) {
          throw new Error('Codex turn/start returned no turn ID')
        }
        if (active !== turnState || session.closed) return
        turnState.id = turn.id
        for (const [method, params] of turnState.early.splice(0)) {
          if (active !== turnState || session.closed) break
          notify(method, params)
        }
      } catch (error: unknown) {
        if (active === turnState) {
          active = undefined
        }
        throw error
      }
    }

    transport = new JsonlTransport(session, 'Codex app-server', (raw) => {
      if (session.closed) return
      const msg = raw as {
        id?: number | string
        method?: string
        params?: CodexNotification
        result?: CodexRpcResult
        error?: { message?: string }
      }
      if (typeof msg.method === 'string') {
        if (msg.id != null) {
          transport.trySend(buildUnattendedServerReply(msg.id, msg.method))
        } else if (msg.params !== undefined) {
          notify(msg.method, msg.params)
        }
      } else if (typeof msg.id === 'number') {
        if (msg.error !== undefined) {
          pending.reject(msg.id, new Error(msg.error.message ?? 'Codex RPC error'))
        } else {
          pending.resolve(msg.id, msg.result ?? {})
        }
      }
    })

    try {
      await call('initialize', {
        clientInfo: { name: 'noema_harness', version: CLIENT_VERSION },
      })
      transport.send({ jsonrpc: '2.0', method: 'initialized' })

      const threadMethod = request.resumeSessionId ? 'thread/resume' : 'thread/start'
      const threadParams: Record<string, unknown> = { cwd: request.cwd }
      if (request.resumeSessionId !== undefined) threadParams.threadId = request.resumeSessionId
      if (request.model !== undefined) threadParams.model = request.model

      const { thread } = await call(threadMethod, threadParams)
      if (!thread?.id || (request.resumeSessionId && thread.id !== request.resumeSessionId)) {
        throw new Error('Codex app-server returned an invalid thread ID')
      }
      threadId = thread.id
      request.onSessionId(threadId)
      ready = true
    } catch (error: unknown) {
      pending.rejectAll('Codex app-server handshake failed')
      await session.forceTerminate()
      throw error
    }

    return {
      get remoteSessionId() {
        return threadId
      },
      async send(text: string, mode: DelegationSendMode = 'prompt'): Promise<void> {
        if (session.closed) throw new Error('Codex app-server is closed')
        if (active === undefined) {
          try {
            return await startTurn(text)
          } catch (error: unknown) {
            if (!session.closed && queue.length > 0) {
              queueMicrotask(() => drainNextQueued())
            }
            throw error
          }
        }
        if (mode === 'steer' && active.id !== undefined && queue.length === 0) {
          await call('turn/steer', {
            threadId,
            expectedTurnId: active.id,
            input: [{ type: 'text', text, text_elements: [] }],
          })
          return
        }
        queue.push(text)
      },
      async abort(): Promise<void> {
        if (session.closed || active?.id === undefined) return
        await call('turn/interrupt', { threadId, turnId: active.id })
      },
      async close(): Promise<void> {
        if (session.closed) return
        queue.length = 0
        active = undefined
        session.markClosing()
        pending.rejectAll('Codex app-server closed')
        await session.gracefulClose(closeGraceMs)
      },
    }
  }
}
