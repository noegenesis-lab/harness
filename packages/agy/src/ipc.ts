import { mkdir, unlink } from 'node:fs/promises'
import { createConnection, createServer, type Server } from 'node:net'
import { dirname } from 'node:path'
import {
  type ContextEventInput,
  createWakeupToolSpecs,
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
      }
    }

export interface IpcRequester {
  request<T = unknown>(payload: IpcRequestPayload, timeoutMs?: number): Promise<T>
}

/**
 * Local Unix Domain Socket (or Windows Named Pipe) RPC server hosted by the Antigravity Sidecar.
 * Allows the MCP server and `PreInvocation`/`Stop` Hooks to talk to the single authoritative
 * `WakeupService` instance in milliseconds without file-locking conflicts.
 */
export class WakeupIpcServer {
  private server: Server | undefined

  constructor(
    private readonly socketPath: string,
    private readonly service: WakeupService,
    private readonly dispatcher: AgySessionDispatcher,
  ) {}

  async start(): Promise<void> {
    if (process.platform !== 'win32') {
      await mkdir(dirname(this.socketPath), { recursive: true })
      await unlink(this.socketPath).catch(() => {})
    }

    await new Promise<void>((resolve, reject) => {
      const server = createServer((socket) => {
        socket.setEncoding('utf8')
        let buffer = ''
        socket.on('data', (chunk: string) => {
          buffer += chunk
          let idx = buffer.indexOf('\n')
          while (idx !== -1) {
            const line = buffer.slice(0, idx).trim()
            buffer = buffer.slice(idx + 1)
            if (line.length > 0) {
              void this.handleLine(line).then((resp) => {
                if (!socket.destroyed) {
                  socket.write(`${JSON.stringify(resp)}\n`)
                }
              })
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
        if (!resp.ok) throw new Error(resp.error)
        return resp.result as T
      },
    }
  }

  private async handleLine(line: string): Promise<IpcResponse> {
    let req: IpcRequest
    try {
      req = JSON.parse(line) as IpcRequest
    } catch (error: unknown) {
      return {
        id: '',
        ok: false,
        error: `Malformed IPC JSON: ${error instanceof Error ? error.message : String(error)}`,
      }
    }
    return this.handleRequest(req)
  }

  private async dispatch(req: IpcRequest): Promise<unknown> {
    switch (req.method) {
      case 'health':
        return {
          ok: true,
          pid: process.pid,
          ruleCount: this.service.listRules().length,
          streamCount: this.service.listStreamSources().length,
        }
      case 'tool/list':
        return createWakeupToolSpecs(this.service).map((s) => ({
          name: s.name,
          description: s.description,
          inputSchema: s.parameters,
        }))
      case 'tool/call': {
        const spec = createWakeupToolSpecs(this.service).find((s) => s.name === req.params.name)
        if (spec === undefined) {
          throw new Error(`Unknown tool "${req.params.name}"`)
        }
        return spec.execute(req.params.args, {
          ...(req.params.sessionId === undefined ? {} : { sessionId: req.params.sessionId }),
        })
      }
      case 'event/ingest':
        return this.service.ingestContextEvent(req.params.event)
      case 'hook/pre-invocation': {
        const pending = this.dispatcher.drainPendingInjections(req.params.conversationId)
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
        if (req.params.continuationActive === true) {
          // Still release reentry locks, but respect Antigravity's continuationActive guard unless a new rule fires.
          await this.service.onSessionTurnEnd(req.params.conversationId)
          return { decision: 'allow' } satisfies StopHookResponse
        }
        const continuations = await this.dispatcher.captureStopContinuations(
          req.params.conversationId,
          () => this.service.onSessionTurnEnd(req.params.conversationId),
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
          reject(new Error(`IPC request "${payload.method}" timed out after ${timeoutMs}ms`)),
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
            finish(() => reject(new Error(resp.error)))
          }
        } catch (error: unknown) {
          finish(() => reject(error instanceof Error ? error : new Error(String(error))))
        }
      })
      socket.on('error', (error: Error) => {
        finish(() => reject(error))
      })
      socket.on('end', () => {
        if (!settled) {
          finish(() => reject(new Error('IPC server closed connection before responding')))
        }
      })
    })
  }
}
