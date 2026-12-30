import { randomUUID } from 'node:crypto'
import { chmod, mkdir, stat, unlink } from 'node:fs/promises'
import { createServer, type Server, type Socket } from 'node:net'
import { dirname } from 'node:path'
import {
  type CanonicalToolSpec,
  createHarnessToolSpecs,
  type DelegationService,
  type DispatchMetadata,
  type WakeupService,
} from '@noegenesis/harness-core'
import type { HostReverseDispatchHandler } from './dispatcher.js'
import {
  type DaemonIpcRequestPayload,
  type DaemonIpcResponse,
  extractToolContext,
} from './ipc-client.js'
import { summarizeMetrics } from './metrics.js'
import { acquireSocketLock, isUnixSocketLive } from './socket-lock.js'
import type { DaemonStorageBackend, DaemonTraceStore } from './storage-port.js'

export interface DaemonHealth {
  readonly ok: true
  readonly pid: number
  readonly backend: DaemonStorageBackend
  readonly ruleCount: number
  readonly streamCount: number
  readonly delegationCount: number
  readonly activeDelegations: number
  readonly connectedHosts: readonly string[]
  readonly httpUrl?: string
}

export interface DaemonIpcServerDeps {
  readonly socketPath: string
  readonly lockPath: string
  readonly backend: DaemonStorageBackend
  readonly service: WakeupService
  readonly delegation: DelegationService
  readonly traces: DaemonTraceStore
  readonly getConnectedHosts: () => readonly string[]
  readonly registerHost?: (hostId: string, handler: HostReverseDispatchHandler) => void
  readonly unregisterHost?: (hostId: string) => void
  readonly getHttpUrl?: () => string | undefined
  readonly onRequestStop?: () => void
  readonly onToolCallTrace?: (
    toolName: string,
    args: unknown,
    result: unknown,
    context: { sessionId?: string; callerDelegationId?: string; callerHost?: string },
  ) => void
}

type DaemonIpcRequest =
  | (DaemonIpcRequestPayload & { readonly id: string })
  | {
      readonly id: string
      readonly method: 'host/register'
      readonly params: { readonly hostId: string }
    }

interface PendingReverseCall {
  readonly socket: Socket
  readonly resolve: (value: unknown) => void
  readonly reject: (err: Error) => void
  readonly timer: ReturnType<typeof setTimeout>
}

const REVERSE_DISPATCH_TIMEOUT_MS = 30_000

/**
 * Single-instance Unix socket (`0600`) NDJSON IPC server exposing daemon tools,
 * explicit caller-identity routing, lifecycle hooks, trace queries, and metrics.
 */
export class DaemonIpcServer {
  private server: Server | undefined
  private boundSocketIno: number | undefined
  private readonly pendingReverse = new Map<string, PendingReverseCall>()
  private readonly toolSpecs: readonly CanonicalToolSpec[]
  private readonly toolSpecByName: ReadonlyMap<string, CanonicalToolSpec>
  private readonly toolListItems: ReadonlyArray<{
    readonly name: string
    readonly description: string
    readonly inputSchema: CanonicalToolSpec['parameters']
  }>

  constructor(private readonly deps: DaemonIpcServerDeps) {
    this.toolSpecs = createHarnessToolSpecs(deps.service, deps.delegation)
    this.toolSpecByName = new Map(this.toolSpecs.map((spec) => [spec.name, spec]))
    this.toolListItems = this.toolSpecs.map((spec) => ({
      name: spec.name,
      description: spec.description,
      inputSchema: spec.parameters,
    }))
  }

  async start(): Promise<void> {
    const isUnix = process.platform !== 'win32'
    let releaseLock: (() => Promise<void>) | undefined
    if (isUnix) {
      await mkdir(dirname(this.deps.socketPath), { recursive: true, mode: 0o700 })
      releaseLock = await acquireSocketLock(this.deps.lockPath)
    }

    try {
      if (isUnix) {
        if (await isUnixSocketLive(this.deps.socketPath)) {
          const err = new Error(
            `Daemon socket "${this.deps.socketPath}" is already hosted by a live daemon`,
          ) as NodeJS.ErrnoException
          err.code = 'EADDRINUSE'
          throw err
        }
        await unlink(this.deps.socketPath).catch(() => {})
      }

      await new Promise<void>((resolve, reject) => {
        const server = createServer((socket) => {
          const registeredHostIds = new Set<string>()
          socket.setEncoding('utf8')
          socket.on('error', () => {
            // Ignore disconnects from short-lived CLI/hook clients.
          })
          socket.on('close', () => {
            for (const hostId of registeredHostIds) {
              this.deps.unregisterHost?.(hostId)
            }
            registeredHostIds.clear()
            for (const [id, entry] of this.pendingReverse.entries()) {
              if (entry.socket === socket) {
                this.pendingReverse.delete(id)
                clearTimeout(entry.timer)
                entry.reject(new Error('Connected host socket closed during dispatch'))
              }
            }
          })
          let buffer = ''
          socket.on('data', (chunk: string) => {
            buffer += chunk
            let idx = buffer.indexOf('\n')
            while (idx !== -1) {
              const line = buffer.slice(0, idx).trim()
              buffer = buffer.slice(idx + 1)
              if (line.length > 0) {
                void this.handleLine(line, socket, registeredHostIds)
              }
              idx = buffer.indexOf('\n')
            }
          })
        })
        server.once('error', reject)
        server.listen(this.deps.socketPath, () => {
          server.removeListener('error', reject)
          this.server = server
          resolve()
        })
      })

      if (isUnix) {
        await chmod(this.deps.socketPath, 0o600).catch(() => {})
        try {
          const st = await stat(this.deps.socketPath)
          this.boundSocketIno = st.ino
        } catch {
          this.boundSocketIno = undefined
        }
      }
    } finally {
      if (releaseLock !== undefined) {
        await releaseLock()
      }
    }
  }

  async stop(): Promise<void> {
    for (const [id, entry] of this.pendingReverse.entries()) {
      this.pendingReverse.delete(id)
      clearTimeout(entry.timer)
      entry.reject(new Error('Daemon IPC server stopped'))
    }
    const server = this.server
    this.server = undefined
    if (server !== undefined) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
      })
    }
    if (process.platform !== 'win32' && this.boundSocketIno !== undefined) {
      try {
        const st = await stat(this.deps.socketPath)
        if (st.ino === this.boundSocketIno) {
          await unlink(this.deps.socketPath).catch(() => {})
        }
      } catch {
        // Already removed.
      }
    }
    this.boundSocketIno = undefined
  }

  private async handleLine(
    line: string,
    socket: Socket,
    registeredHostIds: Set<string>,
  ): Promise<void> {
    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(line) as Record<string, unknown>
    } catch {
      this.write(socket, { id: 'unknown', ok: false, error: 'Malformed JSON request' })
      return
    }
    // Response to an outgoing reverse `host/dispatch` call (no `method` field).
    if (typeof parsed.method !== 'string' && typeof parsed.id === 'string') {
      const entry = this.pendingReverse.get(parsed.id)
      if (entry !== undefined && entry.socket === socket) {
        this.pendingReverse.delete(parsed.id)
        clearTimeout(entry.timer)
        if (parsed.ok === true) {
          entry.resolve(parsed.result)
        } else {
          entry.reject(
            new Error(typeof parsed.error === 'string' ? parsed.error : 'Host dispatch failed'),
          )
        }
      }
      return
    }
    const req = parsed as unknown as DaemonIpcRequest
    try {
      const result = await this.dispatch(req, socket, registeredHostIds)
      this.write(socket, { id: req.id, ok: true, result })
      if (req.method === 'daemon/stop') {
        this.deps.onRequestStop?.()
      }
    } catch (error: unknown) {
      this.write(socket, {
        id: req.id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  private sendReverseDispatch<T>(socket: Socket, params: Record<string, unknown>): Promise<T> {
    if (socket.destroyed || !socket.writable) {
      return Promise.reject(new Error('Host socket is not writable'))
    }
    const id = randomUUID()
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingReverse.delete(id)
        reject(new Error(`Host dispatch timed out after ${REVERSE_DISPATCH_TIMEOUT_MS}ms`))
      }, REVERSE_DISPATCH_TIMEOUT_MS)
      timer.unref?.()
      this.pendingReverse.set(id, {
        socket,
        resolve: (v) => resolve(v as T),
        reject,
        timer,
      })
      socket.write(`${JSON.stringify({ id, method: 'host/dispatch', params })}\n`)
    })
  }

  private write(socket: Socket, resp: DaemonIpcResponse): void {
    if (!socket.destroyed && socket.writable) {
      socket.write(`${JSON.stringify(resp)}\n`)
    }
  }

  private async dispatch(
    req: DaemonIpcRequest,
    socket: Socket,
    registeredHostIds: Set<string>,
  ): Promise<unknown> {
    switch (req.method) {
      case 'host/register': {
        const hostId = req.params.hostId?.trim()
        if (!hostId) {
          throw new Error('host/register requires a non-empty hostId')
        }
        if (this.deps.registerHost === undefined) {
          throw new Error('Daemon does not support persistent host registration')
        }
        registeredHostIds.add(hostId)
        this.deps.registerHost(hostId, {
          inject: (sessionId: string, text: string, meta: DispatchMetadata) =>
            this.sendReverseDispatch<{ readonly delivered: boolean; readonly sessionId?: string }>(
              socket,
              { action: 'inject', sessionId, text, meta },
            ),
          wakeup: (
            sessionId: string,
            mode: 'followup' | 'steer',
            text: string,
            meta: DispatchMetadata,
          ) =>
            this.sendReverseDispatch<{ readonly sessionId: string }>(socket, {
              action: 'wakeup',
              sessionId,
              mode,
              text,
              meta,
            }),
        })
        return { hostId, connected: true }
      }
      case 'health': {
        const delegations = this.deps.delegation.listDelegations()
        const httpUrl = this.deps.getHttpUrl?.()
        const health: DaemonHealth = {
          ok: true,
          pid: process.pid,
          backend: this.deps.backend,
          ruleCount: this.deps.service.listRules().length,
          streamCount: this.deps.service.listStreamSources().length,
          delegationCount: delegations.length,
          activeDelegations: delegations.filter(
            (d) => d.status === 'starting' || d.status === 'running',
          ).length,
          connectedHosts: this.deps.getConnectedHosts(),
          ...(httpUrl === undefined ? {} : { httpUrl }),
        }
        return health
      }
      case 'tool/list':
        return this.toolListItems
      case 'tool/call': {
        const spec = this.toolSpecByName.get(req.params.name)
        if (spec === undefined) {
          throw new Error(`Unknown tool "${req.params.name}"`)
        }
        const context = extractToolContext(req.params)
        const result = await spec.execute(req.params.args, context)
        this.deps.onToolCallTrace?.(req.params.name, req.params.args, result, context)
        return result
      }
      case 'event/ingest': {
        const res = await this.deps.service.ingestContextEvent(req.params.event)
        if (!req.params.event.source.startsWith('delegation:')) {
          this.deps.traces.append({
            type: 'message',
            payload: {
              source: req.params.event.source,
              eventType: req.params.event.type,
              matchedRuleIds: res.matchedRuleIds,
            },
          })
        }
        return res
      }
      case 'session/turn-end':
        await this.deps.service.onSessionTurnEnd(req.params.sessionId)
        return { ok: true }
      case 'session/release-locks':
        this.deps.service.releaseTurnEndLocks(req.params.sessionId)
        return { ok: true }
      case 'delegation/cancel-subtree':
        return this.deps.delegation.cancelSubtree(req.params)
      case 'trace/list':
        return this.deps.traces.list(req.params)
      case 'metrics/summary':
        return summarizeMetrics(this.deps.delegation.listDelegations())
      case 'daemon/stop':
        return { ok: true, stopping: true }
    }
  }
}
