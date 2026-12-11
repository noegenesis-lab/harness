import { mkdir, unlink } from 'node:fs/promises'
import { createConnection, createServer, type Server } from 'node:net'
import { dirname } from 'node:path'
import {
  type ContextEventInput,
  createHarnessToolSpecs,
  type DelegationService,
  type WakeupService,
} from '@noegenesis/harness-core'
import type { AgySessionDispatcher } from './agy-dispatcher.js'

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
      readonly method: 'hook/pre-invocation'
      readonly params: { readonly conversationId: string }
    }
  | {
      readonly id: string
      readonly method: 'hook/stop'
      readonly params: {
        readonly conversationId: string
        readonly continuationActive?: boolean
        readonly terminationReason?: string
      }
    }

export type IpcResponse =
  | { readonly id: string; readonly ok: true; readonly result: unknown }
  | { readonly id: string; readonly ok: false; readonly error: string }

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
      readonly method: 'hook/pre-invocation'
      readonly params: { readonly conversationId: string }
    }
  | {
      readonly method: 'hook/stop'
      readonly params: {
        readonly conversationId: string
        readonly continuationActive?: boolean
        readonly terminationReason?: string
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
export class WakeupIpcServer {
  private server: Server | undefined
  private lastSeenConversationId: string | undefined

  constructor(
    private readonly socketPath: string,
    private readonly service: WakeupService,
    private readonly dispatcher: AgySessionDispatcher,
    private readonly delegation?: DelegationService,
    private readonly wakeupQueueDir?: string,
  ) {}

  async start(): Promise<void> {
    if (process.platform !== 'win32') {
      await mkdir(dirname(this.socketPath), { recursive: true })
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
  }

  async stop(): Promise<void> {
    const server = this.server
    this.server = undefined
    if (server !== undefined) {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
    if (process.platform !== 'win32') {
      await unlink(this.socketPath).catch(() => {})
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
      if (stopResp.decision === 'continue' && stopResp.reason) {
        void this.dispatcher
          .wakeup(
            { kind: 'session', sessionId: req.params.conversationId },
            'followup',
            stopResp.reason,
            {
              ruleId: 'stop-hook-fallback',
              ruleName: 'Stop Hook Fallback',
              triggerKind: 'turn_end',
            },
          )
          .catch(() => {})
      }
    }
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
          agentApiAvailable: Boolean(process.env.ANTIGRAVITY_LS_ADDRESS),
          ...(this.wakeupQueueDir === undefined ? {} : { wakeupQueueDir: this.wakeupQueueDir }),
          ...(this.lastSeenConversationId === undefined
            ? {}
            : { lastSeenConversationId: this.lastSeenConversationId }),
        }
      case 'tool/list':
        return createHarnessToolSpecs(this.service, this.delegation).map((s) => ({
          name: s.name,
          description: s.description,
          inputSchema: s.parameters,
        }))
      case 'tool/call': {
        const spec = createHarnessToolSpecs(this.service, this.delegation).find(
          (s) => s.name === req.params.name,
        )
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
      case 'hook/pre-invocation': {
        if (req.params.conversationId.length > 0) {
          this.lastSeenConversationId = req.params.conversationId
        }
        const pending = this.dispatcher.drainPendingInjections(req.params.conversationId)
        const queuedWakeups = await this.dispatcher.claimQueuedWakeupsIfNoWaiter(
          req.params.conversationId,
        )
        const messages = [
          ...pending.map((item) => item.text),
          ...queuedWakeups.map((item) => item.text),
        ]
        if (messages.length === 0) {
          return {} satisfies PreInvocationHookResponse
        }
        return {
          injectSteps: messages.map((text) => ({
            systemMessage: { systemMessage: text },
          })),
        } satisfies PreInvocationHookResponse
      }
      case 'hook/stop': {
        if (req.params.conversationId.length > 0) {
          this.lastSeenConversationId = req.params.conversationId
        }
        if (
          req.params.continuationActive === true ||
          req.params.terminationReason === 'USER_CANCELED'
        ) {
          // Release prior turn-end locks WITHOUT evaluating `turn_end` or deferred rules,
          // respecting Antigravity's continuationActive loop guard and explicit user cancel.
          this.service.releaseTurnEndLocks(req.params.conversationId)
          return { decision: 'allow' } satisfies StopHookResponse
        }
        const queuedWakeups = await this.dispatcher.claimQueuedWakeupsIfNoWaiter(
          req.params.conversationId,
        )
        const continuations = await this.dispatcher.captureStopContinuations(
          req.params.conversationId,
          () => this.service.onSessionTurnEnd(req.params.conversationId),
        )
        const combined = [...queuedWakeups.map((item) => item.text), ...continuations]
        if (combined.length === 0) {
          return { decision: 'allow' } satisfies StopHookResponse
        }
        return {
          decision: 'continue',
          reason: combined.join('\n\n---\n\n'),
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
