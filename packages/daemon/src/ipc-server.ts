import { chmod, mkdir, stat, unlink } from 'node:fs/promises'
import { createServer, type Server, type Socket } from 'node:net'
import { dirname } from 'node:path'
import {
  type CanonicalToolSpec,
  createHarnessToolSpecs,
  type DelegationService,
  type WakeupService,
} from '@noegenesis/harness-core'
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
  readonly getHttpUrl?: () => string | undefined
  readonly onRequestStop?: () => void
  readonly onToolCallTrace?: (
    toolName: string,
    args: unknown,
    result: unknown,
    context: { sessionId?: string; callerDelegationId?: string; callerHost?: string },
  ) => void
}

type DaemonIpcRequest = DaemonIpcRequestPayload & { readonly id: string }

/**
 * Single-instance Unix socket (`0600`) NDJSON IPC server exposing daemon tools,
 * explicit caller-identity routing, lifecycle hooks, trace queries, and metrics.
 */
export class DaemonIpcServer {
  private server: Server | undefined
  private boundSocketIno: number | undefined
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
          socket.setEncoding('utf8')
          socket.on('error', () => {
            // Ignore disconnects from short-lived CLI/hook clients.
          })
          let buffer = ''
          socket.on('data', (chunk: string) => {
            buffer += chunk
            let idx = buffer.indexOf('\n')
            while (idx !== -1) {
              const line = buffer.slice(0, idx).trim()
              buffer = buffer.slice(idx + 1)
              if (line.length > 0) {
                void this.handleLine(line, socket)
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

  private async handleLine(line: string, socket: Socket): Promise<void> {
    let req: DaemonIpcRequest
    try {
      req = JSON.parse(line) as DaemonIpcRequest
    } catch {
      this.write(socket, { id: 'unknown', ok: false, error: 'Malformed JSON request' })
      return
    }
    try {
      const result = await this.dispatch(req)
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

  private write(socket: Socket, resp: DaemonIpcResponse): void {
    if (!socket.destroyed && socket.writable) {
      socket.write(`${JSON.stringify(resp)}\n`)
    }
  }

  private async dispatch(req: DaemonIpcRequest): Promise<unknown> {
    switch (req.method) {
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
