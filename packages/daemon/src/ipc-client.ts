import { randomUUID } from 'node:crypto'
import { createConnection } from 'node:net'
import type { ContextEventInput, ToolExecutionContext } from '@noegenesis/harness-core'
import type { TraceQuery } from './trace-store.js'

export interface DaemonIpcResponse<T = unknown> {
  readonly id: string
  readonly ok: boolean
  readonly result?: T
  readonly error?: string
}

export class DaemonIpcTransportError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'DaemonIpcTransportError'
  }
}

export interface DaemonToolCallParams {
  readonly name: string
  readonly args: unknown
  readonly sessionId?: string
  readonly callerDelegationId?: string
  readonly callerHost?: string
}

export type DaemonIpcRequestPayload =
  | { readonly method: 'health' }
  | { readonly method: 'tool/list' }
  | { readonly method: 'tool/call'; readonly params: DaemonToolCallParams }
  | { readonly method: 'event/ingest'; readonly params: { readonly event: ContextEventInput } }
  | { readonly method: 'session/turn-end'; readonly params: { readonly sessionId: string } }
  | { readonly method: 'session/release-locks'; readonly params: { readonly sessionId: string } }
  | {
      readonly method: 'delegation/cancel-subtree'
      readonly params: { readonly delegationId?: string; readonly rootRunId?: string }
    }
  | { readonly method: 'trace/list'; readonly params?: TraceQuery }
  | { readonly method: 'metrics/summary' }
  | { readonly method: 'daemon/stop' }

export function extractToolContext(raw: DaemonToolCallParams): ToolExecutionContext {
  return {
    ...(raw.sessionId === undefined ? {} : { sessionId: raw.sessionId }),
    ...(raw.callerDelegationId === undefined ? {} : { callerDelegationId: raw.callerDelegationId }),
    ...(raw.callerHost === undefined ? {} : { callerHost: raw.callerHost }),
  }
}

export class DaemonIpcClient {
  constructor(private readonly socketPath: string) {}

  request<T = unknown>(payload: DaemonIpcRequestPayload, timeoutMs = 15_000): Promise<T> {
    const id = randomUUID()
    const line = `${JSON.stringify({ id, ...payload })}\n`

    return new Promise<T>((resolve, reject) => {
      let settled = false
      let buffer = ''
      const socket = createConnection(this.socketPath)

      const finishError = (err: Error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        socket.destroy()
        reject(err)
      }

      const timer = setTimeout(() => {
        finishError(
          new DaemonIpcTransportError(
            `Daemon IPC request "${payload.method}" timed out after ${timeoutMs}ms`,
          ),
        )
      }, timeoutMs)
      timer.unref?.()

      socket.setEncoding('utf8')
      socket.once('connect', () => {
        socket.write(line)
      })
      socket.on('data', (chunk: string) => {
        buffer += chunk
        const idx = buffer.indexOf('\n')
        if (idx === -1) return
        const rawLine = buffer.slice(0, idx).trim()
        let resp: DaemonIpcResponse<T>
        try {
          resp = JSON.parse(rawLine) as DaemonIpcResponse<T>
        } catch (error) {
          finishError(
            new DaemonIpcTransportError(
              `Invalid JSON from daemon IPC: ${error instanceof Error ? error.message : String(error)}`,
            ),
          )
          return
        }
        settled = true
        clearTimeout(timer)
        socket.end()
        if (resp.ok) {
          resolve(resp.result as T)
        } else {
          reject(new Error(resp.error ?? `Daemon IPC error for "${payload.method}"`))
        }
      })
      socket.once('error', (err) => {
        finishError(new DaemonIpcTransportError(err.message))
      })
      socket.once('close', () => {
        if (!settled) {
          finishError(
            new DaemonIpcTransportError(`Daemon IPC connection closed before "${payload.method}"`),
          )
        }
      })
    })
  }
}
