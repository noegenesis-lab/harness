import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { DelegationSendMode } from '../domain/types.js'
import type {
  DelegationDriver,
  DelegationDriverSpawnRequest,
  DelegationSessionHandle,
  DelegationTurnResult,
} from '../services/delegation-ports.js'
import { LfLineSplitter } from './jsonl-stream-parser.js'

const MAX_STDERR_TAIL_BYTES = 4_096
const DEFAULT_REQUEST_TIMEOUT_MS = 20_000
const DEFAULT_CLOSE_GRACE_MS = 3_000

function readPackageVersion(): string {
  try {
    const dir = dirname(fileURLToPath(import.meta.url))
    const raw = readFileSync(join(dir, '..', '..', 'package.json'), 'utf8')
    const pkg = JSON.parse(raw) as { version?: unknown }
    if (typeof pkg.version === 'string' && pkg.version.length > 0) {
      return pkg.version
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
  readonly messages: string[]
  readonly early: Array<readonly [string, CodexNotification]>
}

interface PendingRpcCall {
  readonly finish: (result?: CodexRpcResult, error?: Error) => void
}

function appendTail(existing: string, chunk: string): string {
  const combined = existing + chunk
  if (combined.length <= MAX_STDERR_TAIL_BYTES) return combined
  return combined.slice(combined.length - MAX_STDERR_TAIL_BYTES)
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

    const requestTimeoutMs = this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    const closeGraceMs = this.options.closeGraceMs ?? DEFAULT_CLOSE_GRACE_MS

    let stderrTail = ''
    let closed = false
    let ready = false
    let sequence = 0
    let threadId = ''
    const pending = new Map<number, PendingRpcCall>()
    const queue: string[] = []
    let active: ActiveTurnState | undefined

    const rejectAllPending = (reason: string) => {
      for (const entry of [...pending.values()]) {
        entry.finish(undefined, new Error(reason))
      }
    }

    const write = (message: Record<string, unknown>) => {
      if (closed || !child.stdin.writable || child.killed) {
        throw new Error('Codex app-server is closed')
      }
      child.stdin.write(`${JSON.stringify(message)}\n`)
    }

    const call = (method: string, params: Record<string, unknown>) =>
      new Promise<CodexRpcResult>((resolve, reject) => {
        const id = ++sequence
        const finish = (result?: CodexRpcResult, error?: Error) => {
          clearTimeout(timer)
          pending.delete(id)
          if (error !== undefined) reject(error)
          else resolve(result ?? {})
        }
        const timer = setTimeout(() => {
          finish(undefined, new Error(`Codex "${method}" timed out after ${requestTimeoutMs}ms`))
          // A timed-out control call (especially turn/start) leaves protocol state uncertain.
          try {
            child.kill('SIGKILL')
          } catch {
            // Ignore.
          }
        }, requestTimeoutMs)
        timer.unref?.()

        pending.set(id, { finish })
        try {
          write({ jsonrpc: '2.0', id, method, params })
        } catch (error: unknown) {
          finish(undefined, error instanceof Error ? error : new Error(String(error)))
        }
      })

    const drainNextQueued = () => {
      if (closed || active !== undefined) return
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
      if (closed) return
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
      settle({
        ok,
        text,
        aborted,
        ...(!ok && !aborted ? { error: turn.error?.message ?? `Codex turn ${turn.status}` } : {}),
      })
    }

    const startTurn = async (text: string) => {
      const turnState: ActiveTurnState = { messages: [], early: [] }
      active = turnState
      try {
        const { turn } = await call('turn/start', {
          threadId,
          input: [{ type: 'text', text, text_elements: [] }],
        })
        if (!turn?.id) {
          throw new Error('Codex turn/start returned no turn ID')
        }
        if (active !== turnState || closed) return
        turnState.id = turn.id
        for (const [method, params] of turnState.early.splice(0)) {
          if (active !== turnState || closed) break
          notify(method, params)
        }
      } catch (error: unknown) {
        if (active === turnState) {
          active = undefined
        }
        // Drain any follow-ups queued while turn/start was in flight so they are never stranded.
        if (!closed && queue.length > 0) {
          queueMicrotask(() => drainNextQueued())
        }
        throw error
      }
    }

    const splitter = new LfLineSplitter((line) => {
      if (closed) return
      let msg: {
        id?: number | string
        method?: string
        params?: CodexNotification
        result?: CodexRpcResult
        error?: { message?: string }
      }
      try {
        const parsed = JSON.parse(line)
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return
        msg = parsed
      } catch {
        return
      }

      if (typeof msg.method === 'string') {
        if (msg.id != null) {
          try {
            if (child.stdin.writable) {
              write(buildUnattendedServerReply(msg.id, msg.method))
            }
          } catch {
            // Ignore write failures while shutting down.
          }
        } else if (msg.params !== undefined) {
          notify(msg.method, msg.params)
        }
      } else if (typeof msg.id === 'number') {
        pending
          .get(msg.id)
          ?.finish(
            msg.result,
            msg.error ? new Error(msg.error.message ?? 'Codex RPC error') : undefined,
          )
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
        const unexpected = ready && !closed
        closed = true
        queue.length = 0
        active = undefined
        rejectAllPending(
          `Codex app-server exited (code=${code ?? 'null'}, signal=${signal ?? 'none'})${stderrTail.trim() ? `: ${stderrTail.trim()}` : ''}`,
        )
        if (unexpected) {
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

    const close = async () => {
      if (closed) return exitPromise
      closed = true
      queue.length = 0
      active = undefined
      rejectAllPending('Codex app-server closed')
      try {
        child.stdin.end()
      } catch {
        // Ignore already-closed stdin.
      }
      const termTimer = setTimeout(() => {
        try {
          child.kill('SIGTERM')
        } catch {
          // Ignore.
        }
        const hardTimer = setTimeout(() => {
          try {
            child.kill('SIGKILL')
          } catch {
            // Ignore.
          }
        }, 1_000)
        hardTimer.unref?.()
      }, closeGraceMs)
      termTimer.unref?.()
      await exitPromise
      clearTimeout(termTimer)
    }

    try {
      await call('initialize', {
        clientInfo: { name: 'noema_harness', version: CLIENT_VERSION },
      })
      write({ jsonrpc: '2.0', method: 'initialized' })

      const threadMethod = request.resumeSessionId ? 'thread/resume' : 'thread/start'
      const threadParams: Record<string, unknown> = { cwd: request.cwd }
      if (request.resumeSessionId !== undefined) {
        threadParams.threadId = request.resumeSessionId
      }
      if (request.model !== undefined) {
        threadParams.model = request.model
      }

      const { thread } = await call(threadMethod, threadParams)
      if (!thread?.id || (request.resumeSessionId && thread.id !== request.resumeSessionId)) {
        throw new Error('Codex app-server returned an invalid thread ID')
      }
      threadId = thread.id
      request.onSessionId(threadId)
      ready = true
    } catch (error: unknown) {
      closed = true
      rejectAllPending('Codex app-server handshake failed')
      await forceTerminateChild(child, exitPromise)
      throw error
    }

    return {
      get remoteSessionId() {
        return threadId
      },
      async send(text: string, mode: DelegationSendMode = 'prompt'): Promise<void> {
        if (closed) throw new Error('Codex app-server is closed')
        if (active === undefined) {
          return startTurn(text)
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
        if (closed || active?.id === undefined) return
        await call('turn/interrupt', { threadId, turnId: active.id })
      },
      close,
    }
  }
}
