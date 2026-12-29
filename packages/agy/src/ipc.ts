import { chmod, mkdir, open, readFile, stat, unlink } from 'node:fs/promises'
import { createConnection, createServer, type Server } from 'node:net'
import { dirname } from 'node:path'
import {
  type CanonicalToolSpec,
  type ContextEventInput,
  createHarnessToolSpecs,
  type DelegationService,
  type WakeupService,
} from '@noegenesis/harness-core'
import type { AgySessionCredentials, AgySessionDispatcher } from './agy-dispatcher.js'

export type IpcRequest =
  | { readonly id: string; readonly method: 'health' }
  | { readonly id: string; readonly method: 'tool/list' }
  | {
      readonly id: string
      readonly method: 'tool/call'
      readonly params: {
        readonly name: string
        readonly args: unknown
        readonly sessionId?: string
      }
    }
  | {
      readonly id: string
      readonly method: 'event/ingest'
      readonly params: { readonly event: ContextEventInput }
    }
  | {
      readonly id: string
      readonly method: 'hook/session-start'
      readonly params: {
        readonly conversationId?: string
        readonly credentials?: AgySessionCredentials
      }
    }
  | {
      readonly id: string
      readonly method: 'hook/pre-invocation'
      readonly params: {
        readonly conversationId: string
        readonly credentials?: AgySessionCredentials
      }
    }
  | {
      readonly id: string
      readonly method: 'hook/stop'
      readonly params: {
        readonly conversationId: string
        readonly continuationActive?: boolean
        readonly terminationReason?: string
        readonly credentials?: AgySessionCredentials
      }
    }

export type IpcResponse =
  | { readonly id: string; readonly ok: true; readonly result: unknown }
  | { readonly id: string; readonly ok: false; readonly error: string }

export type SessionStartHookResponse = Record<string, never>

export interface PreInvocationHookResponse {
  readonly injectSteps?: ReadonlyArray<{
    readonly systemMessage: { readonly systemMessage: string }
  }>
}

export interface StopHookResponse {
  readonly decision: 'allow' | 'continue'
  readonly reason?: string
}

export type IpcRequestPayload =
  | { readonly method: 'health' }
  | { readonly method: 'tool/list' }
  | {
      readonly method: 'tool/call'
      readonly params: {
        readonly name: string
        readonly args: unknown
        readonly sessionId?: string
      }
    }
  | {
      readonly method: 'event/ingest'
      readonly params: { readonly event: ContextEventInput }
    }
  | {
      readonly method: 'hook/session-start'
      readonly params: {
        readonly conversationId?: string
        readonly credentials?: AgySessionCredentials
      }
    }
  | {
      readonly method: 'hook/pre-invocation'
      readonly params: {
        readonly conversationId: string
        readonly credentials?: AgySessionCredentials
      }
    }
  | {
      readonly method: 'hook/stop'
      readonly params: {
        readonly conversationId: string
        readonly continuationActive?: boolean
        readonly terminationReason?: string
        readonly credentials?: AgySessionCredentials
      }
    }

export interface IpcRequester {
  request<T = unknown>(payload: IpcRequestPayload, timeoutMs?: number): Promise<T>
}

/** Raised when the Sidecar IPC socket cannot be reached (offline / permission / missing socket). */
export class IpcTransportError extends Error {
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message)
    this.name = 'IpcTransportError'
  }
}

/** Raised when the Sidecar IPC server is reachable and explicitly returned an application error. */
export class IpcRemoteError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'IpcRemoteError'
  }
}

/** Raised when an IPC request connected to the Sidecar but timed out awaiting a response. */
export class IpcTimeoutError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'IpcTimeoutError'
  }
}

/**
 * Local Unix Domain Socket (or Windows Named Pipe) RPC server hosted by the Antigravity Sidecar.
 * Allows the MCP server and `PreInvocation`/`Stop` Hooks to talk to the single authoritative
 * `WakeupService` instance in milliseconds without file-locking conflicts.
 */
const SOCKET_LOCK_STALE_MS = 10_000
const SOCKET_LOCK_WAIT_MS = 2_000
const SOCKET_LOCK_POLL_MS = 40

function getErrnoCode(error: unknown): string | undefined {
  if (error !== null && typeof error === 'object' && 'code' in error) {
    return typeof error.code === 'string' ? error.code : undefined
  }
  return undefined
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error: unknown) {
    return getErrnoCode(error) === 'EPERM'
  }
}

function isUnixSocketLive(socketPath: string): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const socket = createConnection(socketPath)
    let settled = false
    const finish = (live: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      resolve(live)
    }
    const timer = setTimeout(() => finish(false), 300)
    timer.unref?.()
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
  })
}

async function acquireSocketLock(lockPath: string): Promise<() => Promise<void>> {
  const deadline = Date.now() + SOCKET_LOCK_WAIT_MS
  while (true) {
    try {
      const handle = await open(lockPath, 'wx', 0o600)
      try {
        await handle.writeFile(JSON.stringify({ pid: process.pid, createdAt: Date.now() }), 'utf8')
      } finally {
        await handle.close()
      }
      return async () => {
        await unlink(lockPath).catch(() => {})
      }
    } catch (error: unknown) {
      if (getErrnoCode(error) !== 'EEXIST') {
        throw error
      }
      // Inspect whether existing lock belongs to a dead process or expired startup window.
      let stale = false
      try {
        const raw = await readFile(lockPath, 'utf8')
        const parsed = JSON.parse(raw) as { pid?: unknown; createdAt?: unknown }
        const pid = typeof parsed.pid === 'number' ? parsed.pid : -1
        const createdAt = typeof parsed.createdAt === 'number' ? parsed.createdAt : 0
        if (!isPidAlive(pid) || Date.now() - createdAt > SOCKET_LOCK_STALE_MS) {
          stale = true
        }
      } catch {
        try {
          const st = await stat(lockPath)
          if (Date.now() - st.mtimeMs > SOCKET_LOCK_STALE_MS) {
            stale = true
          }
        } catch {
          // Lock vanished between EEXIST and stat; retry immediately.
          continue
        }
      }
      if (stale) {
        await unlink(lockPath).catch(() => {})
        continue
      }
      if (Date.now() >= deadline) {
        const err = new Error(
          `Timed out acquiring IPC socket lock "${lockPath}"`,
        ) as NodeJS.ErrnoException
        err.code = 'EADDRINUSE'
        throw err
      }
      await new Promise((r) => setTimeout(r, SOCKET_LOCK_POLL_MS))
    }
  }
}

export class WakeupIpcServer {
  private server: Server | undefined
  private boundSocketIno: number | undefined
  private lastSeenConversationId: string | undefined
  private readonly toolSpecs: readonly CanonicalToolSpec[]
  private readonly toolSpecByName: ReadonlyMap<string, CanonicalToolSpec>
  private readonly toolListItems: ReadonlyArray<{
    readonly name: string
    readonly description: string
    readonly inputSchema: CanonicalToolSpec['parameters']
  }>

  constructor(
    private readonly socketPath: string,
    private readonly service: WakeupService,
    private readonly dispatcher: AgySessionDispatcher,
    private readonly delegation?: DelegationService,
  ) {
    this.toolSpecs = createHarnessToolSpecs(this.service, this.delegation)
    this.toolSpecByName = new Map(this.toolSpecs.map((spec) => [spec.name, spec]))
    this.toolListItems = this.toolSpecs.map((s) => ({
      name: s.name,
      description: s.description,
      inputSchema: s.parameters,
    }))
  }

  async start(): Promise<void> {
    const isUnix = process.platform !== 'win32'
    let releaseLock: (() => Promise<void>) | undefined
    if (isUnix) {
      await mkdir(dirname(this.socketPath), { recursive: true, mode: 0o700 })
      releaseLock = await acquireSocketLock(`${this.socketPath}.lock`)
    }

    try {
      if (isUnix) {
        if (await isUnixSocketLive(this.socketPath)) {
          const err = new Error(
            `IPC socket "${this.socketPath}" is already hosted by a live daemon`,
          ) as NodeJS.ErrnoException
          err.code = 'EADDRINUSE'
          throw err
        }
        await unlink(this.socketPath).catch(() => {})
      }

      await new Promise<void>((resolve, reject) => {
        const server = createServer((socket) => {
          socket.setEncoding('utf8')
          socket.on('error', () => {
            // Ignore EPIPE / ECONNRESET when hook clients disconnect on timeout.
          })
          let buffer = ''
          socket.on('data', (chunk: string) => {
            buffer += chunk
            let idx = buffer.indexOf('\n')
            while (idx !== -1) {
              const line = buffer.slice(0, idx).trim()
              buffer = buffer.slice(idx + 1)
              if (line.length > 0) {
                void this.handleSocketLine(line, socket)
              }
              idx = buffer.indexOf('\n')
            }
          })
        })
        server.once('error', reject)
        server.listen(this.socketPath, () => {
          server.off('error', reject)
          this.server = server
          resolve()
        })
      })

      if (isUnix) {
        await chmod(this.socketPath, 0o600).catch(() => {})
        const st = await stat(this.socketPath).catch(() => undefined)
        this.boundSocketIno = st?.ino
      }
    } finally {
      if (releaseLock !== undefined) {
        await releaseLock()
      }
    }
  }

  async stop(): Promise<void> {
    const server = this.server
    const expectedIno = this.boundSocketIno
    this.server = undefined
    this.boundSocketIno = undefined
    if (server !== undefined) {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
    if (process.platform !== 'win32' && expectedIno !== undefined) {
      const current = await stat(this.socketPath).catch(() => undefined)
      if (current !== undefined && current.ino === expectedIno) {
        await unlink(this.socketPath).catch(() => {})
      }
    }
  }

  async handleRequest(req: IpcRequest): Promise<IpcResponse> {
    try {
      const result = await this.dispatch(req)
      return { id: req.id, ok: true, result }
    } catch (error: unknown) {
      return {
        id: req.id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }

  /** Create an in-process requester targeting this server directly (useful in sandboxed tests). */
  createDirectClient(): IpcRequester {
    return {
      request: async <T = unknown>(payload: IpcRequestPayload): Promise<T> => {
        const resp = await this.handleRequest({ id: 'direct', ...payload } as IpcRequest)
        if (!resp.ok) throw new IpcRemoteError(resp.error)
        return resp.result as T
      },
    }
  }

  private async handleSocketLine(
    line: string,
    socket: { readonly destroyed: boolean; write(data: string): unknown },
  ): Promise<void> {
    let req: IpcRequest
    try {
      req = JSON.parse(line) as IpcRequest
    } catch (error: unknown) {
      const resp: IpcResponse = {
        id: '',
        ok: false,
        error: `Malformed IPC JSON: ${error instanceof Error ? error.message : String(error)}`,
      }
      if (!socket.destroyed) socket.write(`${JSON.stringify(resp)}\n`)
      return
    }

    const resp = await this.handleRequest(req)
    if (!socket.destroyed) {
      socket.write(`${JSON.stringify(resp)}\n`)
      return
    }

    // If a `Stop` hook client timed out and disconnected while we captured a continuation,
    // fall back to out-of-band `agentapi send-message` so the wakeup is never silently dropped.
    if (req.method === 'hook/stop' && resp.ok) {
      const stopResp = resp.result as StopHookResponse
      const conversationId =
        typeof req.params?.conversationId === 'string' ? req.params.conversationId.trim() : ''
      if (stopResp.decision === 'continue' && stopResp.reason && conversationId.length > 0) {
        void this.dispatcher
          .wakeup({ kind: 'session', sessionId: conversationId }, 'followup', stopResp.reason, {
            ruleId: 'stop-hook-fallback',
            ruleName: 'Stop Hook Fallback',
            triggerKind: 'turn_end',
          })
          .catch(() => {})
      }
    }
  }

  private recordHookContext(
    conversationId: unknown,
    credentials: AgySessionCredentials | undefined,
  ): string {
    const normalizedId = typeof conversationId === 'string' ? conversationId.trim() : ''
    if (normalizedId.length > 0) {
      this.lastSeenConversationId = normalizedId
    }
    if (credentials !== undefined && credentials !== null && typeof credentials === 'object') {
      this.dispatcher.registerSessionCredentials(normalizedId || undefined, credentials)
    }
    return normalizedId
  }

  private async dispatch(req: IpcRequest): Promise<unknown> {
    switch (req.method) {
      case 'health':
        return {
          ok: true,
          pid: process.pid,
          ruleCount: this.service.listRules().length,
          streamCount: this.service.listStreamSources().length,
          delegationCount: this.delegation?.listDelegations().length ?? 0,
          agentApiAvailable:
            Boolean(process.env.ANTIGRAVITY_LS_ADDRESS?.trim()) ||
            this.dispatcher.hasAnySessionCredentials(),
          ...(this.lastSeenConversationId === undefined
            ? {}
            : { lastSeenConversationId: this.lastSeenConversationId }),
        }
      case 'tool/list':
        return this.toolListItems
      case 'tool/call': {
        const spec = this.toolSpecByName.get(req.params.name)
        if (spec === undefined) {
          throw new Error(`Unknown tool "${req.params.name}"`)
        }
        const sessionId = req.params.sessionId ?? this.lastSeenConversationId
        return spec.execute(req.params.args, {
          ...(sessionId === undefined ? {} : { sessionId }),
        })
      }
      case 'event/ingest':
        return this.service.ingestContextEvent(req.params.event)
      case 'hook/session-start': {
        this.recordHookContext(req.params?.conversationId, req.params?.credentials)
        return {} satisfies SessionStartHookResponse
      }
      case 'hook/pre-invocation': {
        const conversationId = this.recordHookContext(
          req.params?.conversationId,
          req.params?.credentials,
        )
        if (conversationId.length === 0) {
          return {} satisfies PreInvocationHookResponse
        }
        const pending = this.dispatcher.drainPendingInjections(conversationId)
        if (pending.length === 0) {
          return {} satisfies PreInvocationHookResponse
        }
        return {
          injectSteps: pending.map((item) => ({
            systemMessage: { systemMessage: item.text },
          })),
        } satisfies PreInvocationHookResponse
      }
      case 'hook/stop': {
        const conversationId = this.recordHookContext(
          req.params?.conversationId,
          req.params?.credentials,
        )
        if (conversationId.length === 0) {
          return { decision: 'allow' } satisfies StopHookResponse
        }
        if (
          req.params.continuationActive === true ||
          req.params.terminationReason === 'USER_CANCELED'
        ) {
          // Release prior turn-end locks WITHOUT evaluating `turn_end` or deferred rules,
          // respecting Antigravity's continuationActive loop guard and explicit user cancel.
          this.service.releaseTurnEndLocks(conversationId)
          return { decision: 'allow' } satisfies StopHookResponse
        }
        const continuations = await this.dispatcher.captureStopContinuations(conversationId, () =>
          this.service.onSessionTurnEnd(conversationId),
        )
        if (continuations.length === 0) {
          return { decision: 'allow' } satisfies StopHookResponse
        }
        return {
          decision: 'continue',
          reason: continuations.join('\n\n---\n\n'),
        } satisfies StopHookResponse
      }
    }
  }
}

/**
 * Lightweight client used by MCP Server and Antigravity Hook commands to call the Sidecar daemon.
 */
export class WakeupIpcClient implements IpcRequester {
  constructor(private readonly socketPath: string) {}

  request<T = unknown>(payload: IpcRequestPayload, timeoutMs = 5_000): Promise<T> {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const fullRequest = { id, ...payload }

    return new Promise<T>((resolve, reject) => {
      const socket = createConnection(this.socketPath)
      let settled = false
      let buffer = ''

      const finish = (fn: () => void) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        socket.destroy()
        fn()
      }

      const timer = setTimeout(() => {
        finish(() =>
          reject(
            new IpcTimeoutError(`IPC request "${payload.method}" timed out after ${timeoutMs}ms`),
          ),
        )
      }, timeoutMs)
      timer.unref?.()

      socket.setEncoding('utf8')
      socket.on('connect', () => {
        socket.write(`${JSON.stringify(fullRequest)}\n`)
      })
      socket.on('data', (chunk: string) => {
        buffer += chunk
        const idx = buffer.indexOf('\n')
        if (idx === -1) return
        const line = buffer.slice(0, idx).trim()
        try {
          const resp = JSON.parse(line) as IpcResponse
          if (resp.ok) {
            finish(() => resolve(resp.result as T))
          } else {
            finish(() => reject(new IpcRemoteError(resp.error)))
          }
        } catch (error: unknown) {
          finish(() => reject(error instanceof Error ? error : new Error(String(error))))
        }
      })
      socket.on('error', (error: NodeJS.ErrnoException) => {
        finish(() => reject(new IpcTransportError(error.message, error.code)))
      })
      socket.on('end', () => {
        if (!settled) {
          finish(() =>
            reject(new IpcTransportError('IPC server closed connection before responding')),
          )
        }
      })
    })
  }
}
