import {
  ChildProcessScriptRunner,
  ChildProcessStreamFactory,
  type ContextEventInput,
  createDefaultDelegationDrivers,
  type DelegationDriver,
  type DelegationEventPayload,
  DelegationService,
  type DelegationServiceConfig,
  type IngestContextEventResult,
  LocalFileSystemPort,
  type Logger,
  noopLogger,
  type WakeupPluginConfig,
  WakeupService,
} from '@noegenesis/harness-core'
import { CentralSessionDispatcher, type HostReverseDispatchHandler } from './dispatcher.js'
import { DaemonHttpServer, type DaemonHttpServerOptions } from './http-api.js'
import { DaemonIpcServer } from './ipc-server.js'
import { type DaemonPaths, resolveDaemonPaths } from './paths.js'
import { openDaemonStore, resolveStorageConfig } from './storage-factory.js'
import type { DaemonStorageConfig, DaemonStore } from './storage-port.js'
import type { LibSqlClientLike } from './turso-repo.js'

export interface CentralDaemonOptions {
  readonly paths?: Partial<DaemonPaths>
  readonly storage?: DaemonStorageConfig
  readonly tursoClient?: LibSqlClientLike
  readonly http?: DaemonHttpServerOptions | false
  readonly wakeupConfig?: WakeupPluginConfig
  readonly delegationConfig?: DelegationServiceConfig
  readonly drivers?: readonly DelegationDriver[]
  readonly logger?: Logger
  readonly onRequestStop?: () => void
}

export interface RunningCentralDaemon {
  readonly paths: DaemonPaths
  readonly store: DaemonStore
  readonly wakeup: WakeupService
  readonly delegation: DelegationService
  readonly dispatcher: CentralSessionDispatcher
  readonly ipc: DaemonIpcServer
  readonly http?: DaemonHttpServer
  readonly httpUrl?: string
  registerHost(hostId: string, handler: HostReverseDispatchHandler): void
  unregisterHost(hostId: string): void
  stop(): Promise<void>
}

function isDelegationEventPayload(value: unknown): value is DelegationEventPayload {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const obj = value as Record<string, unknown>
  return typeof obj.delegationId === 'string' && typeof obj.harness === 'string'
}

/**
 * Start the single central `noema daemon` orchestrating pluggable storage (SQLite/Turso),
 * append-only `trace_events`, multi-level recursive delegation (`L0 -> L1 -> L2`),
 * Unix socket IPC, and the localhost HTTP + SSE dashboard API.
 */
export async function startCentralDaemon(
  options: CentralDaemonOptions = {},
): Promise<RunningCentralDaemon> {
  const paths = resolveDaemonPaths(options.paths)
  const storageConfig = options.storage ?? resolveStorageConfig(paths)
  const store = await openDaemonStore(storageConfig, options.tursoClient)
  const logger = options.logger ?? noopLogger
  const fsPort = new LocalFileSystemPort(paths.scriptsDir)
  const dispatcher = new CentralSessionDispatcher(store.traces)

  const wakeup = new WakeupService({
    repository: store,
    runner: new ChildProcessScriptRunner(),
    streamFactory: new ChildProcessStreamFactory(),
    dispatcher,
    fs: fsPort,
    ...(options.wakeupConfig === undefined ? {} : { config: options.wakeupConfig }),
    logger,
  })

  // Record delegation lifecycle events (`turn_settled` / `failed` / `exited`) into `trace_events`.
  const originalIngest = wakeup.ingestContextEvent.bind(wakeup)
  wakeup.ingestContextEvent = async (
    event: ContextEventInput,
  ): Promise<IngestContextEventResult> => {
    if (event.source.startsWith('delegation:') && isDelegationEventPayload(event.payload)) {
      const p = event.payload
      const isFailure = event.type === 'failed' || event.type === 'exited' || p.ok === false
      if (event.type === 'turn_settled' || event.type === 'failed' || event.type === 'exited') {
        store.traces.append({
          type: isFailure ? 'error' : 'turn_settled',
          harness: p.harness,
          delegationId: p.delegationId,
          ...(p.rootRunId === undefined ? {} : { rootRunId: p.rootRunId }),
          ...(p.parentDelegationId === undefined
            ? {}
            : { parentDelegationId: p.parentDelegationId }),
          ...(p.parentSessionId === undefined ? {} : { sessionId: p.parentSessionId }),
          payload: {
            eventType: event.type,
            status: p.status,
            ...(p.turnIndex === undefined ? {} : { turnIndex: p.turnIndex }),
            ...(p.ok === undefined ? {} : { ok: p.ok }),
            ...(p.aborted === undefined ? {} : { aborted: p.aborted }),
            ...(p.error === undefined ? {} : { error: p.error }),
            ...(p.outputPreview === undefined ? {} : { outputPreview: p.outputPreview }),
            ...(p.metrics === undefined ? {} : { metrics: p.metrics }),
          },
        })
      } else if (event.type === 'progress') {
        store.traces.append({
          type: 'message',
          harness: p.harness,
          delegationId: p.delegationId,
          ...(p.rootRunId === undefined ? {} : { rootRunId: p.rootRunId }),
          ...(p.parentDelegationId === undefined
            ? {}
            : { parentDelegationId: p.parentDelegationId }),
          payload: {
            eventType: 'progress',
            ...(p.outputPreview === undefined ? {} : { outputPreview: p.outputPreview }),
          },
        })
      }
    }
    return originalIngest(event)
  }

  const drivers = options.drivers ?? createDefaultDelegationDrivers()
  const delegation = new DelegationService({
    repository: store,
    wakeupService: wakeup,
    fs: fsPort,
    drivers,
    config: {
      outputsDir: paths.delegationsDir,
      ...(options.delegationConfig ?? {}),
    },
    logger,
  })

  // Wrap the auto-bound delegation dispatcher so `{ kind: 'delegation' }` wakeups emit trace events.
  const baseDelegationDispatcher = wakeup.getDelegationDispatcher()
  if (baseDelegationDispatcher !== undefined) {
    wakeup.setDelegationDispatcher({
      ...(baseDelegationDispatcher.injectDelegation === undefined
        ? {}
        : { injectDelegation: baseDelegationDispatcher.injectDelegation }),
      async wakeupDelegation(delegationId, mode, text, meta) {
        const res = await baseDelegationDispatcher.wakeupDelegation(delegationId, mode, text, meta)
        const targetRec = delegation.getDelegation(delegationId)
        store.traces.append({
          type: 'wakeup',
          delegationId,
          ruleId: meta.ruleId,
          ...(targetRec?.rootRunId === undefined ? {} : { rootRunId: targetRec.rootRunId }),
          ...(targetRec?.harness === undefined ? {} : { harness: targetRec.harness }),
          payload: { mode, ruleName: meta.ruleName, triggerKind: meta.triggerKind },
        })
        return res
      },
    })
  }

  const http =
    options.http === false
      ? undefined
      : new DaemonHttpServer({
          backend: store.backend,
          service: wakeup,
          delegation,
          traces: store.traces,
          getConnectedHosts: () => dispatcher.listConnectedHosts(),
          ...(options.http === undefined ? {} : { options: options.http }),
        })

  const ipc = new DaemonIpcServer({
    socketPath: paths.socketPath,
    lockPath: paths.lockPath,
    backend: store.backend,
    service: wakeup,
    delegation,
    traces: store.traces,
    getConnectedHosts: () => dispatcher.listConnectedHosts(),
    registerHost: (hostId, handler) => dispatcher.registerHost(hostId, handler),
    unregisterHost: (hostId) => dispatcher.unregisterHost(hostId),
    getHttpUrl: () => http?.getUrl(),
    ...(options.onRequestStop === undefined ? {} : { onRequestStop: options.onRequestStop }),
    onToolCallTrace(toolName, args, result, context) {
      if (toolName === 'delegate_spawn' && typeof result === 'object' && result !== null) {
        const r = result as {
          delegationId?: string
          rootRunId?: string
          parentDelegationId?: string
          harness?: string
          depth?: number
          name?: string
          groupId?: string
          callerHost?: string
        }
        store.traces.append({
          type: 'spawn',
          ...(r.rootRunId === undefined ? {} : { rootRunId: r.rootRunId }),
          ...(r.delegationId === undefined ? {} : { delegationId: r.delegationId }),
          ...(r.parentDelegationId === undefined
            ? {}
            : { parentDelegationId: r.parentDelegationId }),
          ...(context.sessionId === undefined ? {} : { sessionId: context.sessionId }),
          ...(r.harness === undefined
            ? {}
            : { harness: r.harness as DelegationEventPayload['harness'] }),
          payload: {
            ...(r.name === undefined ? {} : { name: r.name }),
            ...(r.depth === undefined ? {} : { depth: r.depth }),
            ...(r.groupId === undefined ? {} : { groupId: r.groupId }),
            ...(r.callerHost === undefined ? {} : { callerHost: r.callerHost }),
          },
        })
      } else if (toolName === 'delegate_send' && typeof result === 'object' && result !== null) {
        const r = result as { delegationId?: string; turnIndex?: number }
        const a = (args ?? {}) as { mode?: string }
        const rec =
          r.delegationId !== undefined ? delegation.getDelegation(r.delegationId) : undefined
        store.traces.append({
          type: 'send',
          ...(rec?.rootRunId === undefined ? {} : { rootRunId: rec.rootRunId }),
          ...(r.delegationId === undefined ? {} : { delegationId: r.delegationId }),
          ...(rec?.harness === undefined ? {} : { harness: rec.harness }),
          payload: {
            ...(r.turnIndex === undefined ? {} : { turnIndex: r.turnIndex }),
            mode: a.mode ?? 'prompt',
          },
        })
      }
    },
  })

  await wakeup.start()
  await delegation.start()
  try {
    await ipc.start()
    const httpUrl = http !== undefined ? await http.start() : undefined

    let stopped = false
    const stop = async () => {
      if (stopped) return
      stopped = true
      await http?.stop()
      await ipc.stop()
      await delegation.dispose()
      await wakeup.dispose()
      await store.close()
    }

    return {
      paths,
      store,
      wakeup,
      delegation,
      dispatcher,
      ipc,
      ...(http === undefined ? {} : { http }),
      ...(httpUrl === undefined ? {} : { httpUrl }),
      registerHost(hostId, handler) {
        dispatcher.registerHost(hostId, handler)
      },
      unregisterHost(hostId) {
        dispatcher.unregisterHost(hostId)
      },
      stop,
    }
  } catch (error) {
    await http?.stop().catch(() => {})
    await ipc.stop().catch(() => {})
    await delegation.dispose().catch(() => {})
    await wakeup.dispose().catch(() => {})
    await store.close().catch(() => {})
    throw error
  }
}
