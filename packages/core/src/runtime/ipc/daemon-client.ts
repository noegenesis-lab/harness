import { randomUUID } from 'node:crypto'
import { createConnection, type Socket } from 'node:net'
import { LfLineSplitter } from '../stdio/jsonl-stream-parser.js'

export interface DaemonDispatchMeta {
  readonly ruleId: string
  readonly ruleName: string
  readonly triggerKind: string
}

export interface DaemonHostDispatchParams {
  readonly action: 'inject' | 'wakeup'
  readonly sessionId: string
  readonly mode?: 'followup' | 'steer'
  readonly text: string
  readonly meta: DaemonDispatchMeta
}

export interface DaemonHostDispatchHandler {
  inject?(
    sessionId: string,
    text: string,
    meta: DaemonDispatchMeta,
  ): Promise<{ readonly delivered: boolean; readonly sessionId?: string }>
  wakeup(
    sessionId: string,
    mode: 'followup' | 'steer',
    text: string,
    meta: DaemonDispatchMeta,
  ): Promise<{ readonly sessionId: string }>
}

export interface DaemonClientRequest {
  readonly method: string
  readonly params?: Record<string, unknown>
}

interface DaemonWireResponse<T = unknown> {
  readonly id?: string
  readonly ok?: boolean
  readonly result?: T
  readonly error?: string
  readonly method?: string
  readonly params?: DaemonHostDispatchParams
}

export class DaemonSocketError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'DaemonSocketError'
  }
}

/**
 * Send a single short-lived NDJSON RPC request to the central `noema daemon` Unix socket.
 */
export function requestDaemon<T = unknown>(
  socketPath: string,
  req: DaemonClientRequest,
  timeoutMs = 15_000,
): Promise<T> {
  const id = randomUUID()
  const line = `${JSON.stringify({ id, ...req })}\n`

  return new Promise<T>((resolve, reject) => {
    let settled = false
    const socket = createConnection(socketPath)
    const splitter = new LfLineSplitter((rawLine) => {
      if (settled || rawLine.length === 0) return
      let resp: DaemonWireResponse<T>
      try {
        resp = JSON.parse(rawLine) as DaemonWireResponse<T>
      } catch (error) {
        finishError(
          new DaemonSocketError(
            `Invalid JSON from central daemon: ${error instanceof Error ? error.message : String(error)}`,
          ),
        )
        return
      }
      settled = true
      clearTimeout(timer)
      socket.end()
      if (resp.ok === true) {
        resolve(resp.result as T)
      } else {
        reject(new Error(resp.error ?? `Central daemon error for "${req.method}"`))
      }
    })

    const finishError = (err: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      reject(err)
    }

    const timer = setTimeout(() => {
      finishError(
        new DaemonSocketError(
          `Central daemon request "${req.method}" timed out after ${timeoutMs}ms`,
        ),
      )
    }, timeoutMs)
    timer.unref?.()

    socket.once('connect', () => {
      socket.write(line)
    })
    socket.on('data', (chunk: Buffer | string) => {
      splitter.push(chunk)
    })
    socket.once('error', (err) => {
      finishError(new DaemonSocketError(err.message))
    })
    socket.once('close', () => {
      splitter.flush()
      if (!settled) {
        finishError(
          new DaemonSocketError(`Central daemon connection closed before "${req.method}"`),
        )
      }
    })
  })
}

/**
 * Persistent bidirectional Unix socket client allowing thin host plugins (`dsh`, `pi`)
 * to forward tool/lifecycle calls to the central daemon while receiving reverse
 * `host/dispatch` calls for native `inject` / `followup` / `steer`.
 */
export class DaemonHostConnection {
  private socket: Socket | undefined
  private closed = false
  private readonly pending = new Map<
    string,
    {
      readonly resolve: (value: unknown) => void
      readonly reject: (err: Error) => void
      readonly timer: ReturnType<typeof setTimeout>
    }
  >()

  constructor(
    private readonly socketPath: string,
    private readonly hostId: string,
    private readonly handler: DaemonHostDispatchHandler,
  ) {}

  async connect(timeoutMs = 5_000): Promise<void> {
    if (this.closed) {
      throw new Error('DaemonHostConnection is closed')
    }
    const socket = createConnection(this.socketPath)
    this.socket = socket

    const splitter = new LfLineSplitter((line) => {
      if (line.length === 0) return
      let msg: DaemonWireResponse
      try {
        msg = JSON.parse(line) as DaemonWireResponse
      } catch {
        return
      }
      if (
        msg.method === 'host/dispatch' &&
        typeof msg.id === 'string' &&
        msg.params !== undefined
      ) {
        void this.handleReverseDispatch(msg.id, msg.params)
        return
      }
      if (typeof msg.id === 'string') {
        const entry = this.pending.get(msg.id)
        if (entry === undefined) return
        this.pending.delete(msg.id)
        clearTimeout(entry.timer)
        if (msg.ok === true) {
          entry.resolve(msg.result)
        } else {
          entry.reject(new Error(msg.error ?? 'Central daemon request failed'))
        }
      }
    })

    await new Promise<void>((resolve, reject) => {
      let settled = false
      const onError = (err: Error) => {
        if (!settled) {
          settled = true
          reject(new DaemonSocketError(err.message))
        }
      }
      socket.once('connect', () => {
        if (!settled) {
          settled = true
          socket.removeListener('error', onError)
          resolve()
        }
      })
      socket.once('error', onError)
    })

    socket.on('data', (chunk: Buffer | string) => {
      splitter.push(chunk)
    })
    socket.on('error', () => {
      this.rejectAllPending(new DaemonSocketError('Central daemon socket error'))
    })
    socket.on('close', () => {
      splitter.flush()
      this.rejectAllPending(new DaemonSocketError('Central daemon socket closed'))
    })

    await this.request('host/register', { hostId: this.hostId }, timeoutMs)
  }

  request<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = 40_000,
  ): Promise<T> {
    const socket = this.socket
    if (this.closed || socket === undefined || socket.destroyed || !socket.writable) {
      return Promise.reject(new DaemonSocketError('Central daemon connection is not open'))
    }
    const id = randomUUID()
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(
          new DaemonSocketError(
            `Central daemon request "${method}" timed out after ${timeoutMs}ms`,
          ),
        )
      }, timeoutMs)
      timer.unref?.()
      this.pending.set(id, {
        resolve: (v) => resolve(v as T),
        reject,
        timer,
      })
      socket.write(
        `${JSON.stringify({ id, method, ...(params === undefined ? {} : { params }) })}\n`,
      )
    })
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.rejectAllPending(new DaemonSocketError('DaemonHostConnection closed'))
    const socket = this.socket
    this.socket = undefined
    if (socket !== undefined) {
      socket.end()
      socket.destroy()
    }
  }

  private rejectAllPending(err: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      this.pending.delete(id)
      clearTimeout(entry.timer)
      entry.reject(err)
    }
  }

  private async handleReverseDispatch(id: string, params: DaemonHostDispatchParams): Promise<void> {
    const write = (payload: Record<string, unknown>) => {
      if (this.socket !== undefined && !this.socket.destroyed && this.socket.writable) {
        this.socket.write(`${JSON.stringify(payload)}\n`)
      }
    }
    try {
      if (params.action === 'inject') {
        const result = this.handler.inject
          ? await this.handler.inject(params.sessionId, params.text, params.meta)
          : { delivered: false }
        write({ id, ok: true, result })
        return
      }
      const result = await this.handler.wakeup(
        params.sessionId,
        params.mode ?? 'followup',
        params.text,
        params.meta,
      )
      write({ id, ok: true, result })
    } catch (error: unknown) {
      write({
        id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
}
