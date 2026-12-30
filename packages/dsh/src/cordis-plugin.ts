import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  ChildProcessScriptRunner,
  ChildProcessStreamFactory,
  createDefaultDelegationDrivers,
  DaemonHostConnection,
  type DelegationDriver,
  DelegationService,
  InMemoryWakeupRepository,
  LocalFileSystemPort,
  type Logger,
  type WakeupPluginConfig,
  type WakeupRepository,
  WakeupService,
} from '@noegenesis/harness-core'
import type { DshContext, DshSessionController, DshStorageDomainHandle } from './dsh-host-types.js'
import { DshSessionDispatcher } from './dsh-session-dispatcher.js'
import { registerDaemonProxyTools, registerWakeupTools } from './dsh-tools.js'
import { StorageDomainWakeupRepository, WAKEUP_DOMAIN_SPEC } from './storage-domain-repo.js'

function defaultDshScriptsDir(): string {
  if (process.env.DSH_PROFILE_DIR) {
    return join(process.env.DSH_PROFILE_DIR, 'noema-wakeup', 'scripts')
  }
  return join(homedir(), '.dsh', 'noema-wakeup', 'scripts')
}

function createCordisLogger(ctx: DshContext): Logger {
  return {
    info: (message) => ctx.logger?.info?.(`[noema-harness] ${message}`),
    warn: (message) => ctx.logger?.warn?.(`[noema-harness] ${message}`),
    error: (message) => ctx.logger?.error?.(`[noema-harness] ${message}`),
  }
}

function extractTurnEndSessionId(payload: unknown): string | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined
  const obj = payload as Record<string, unknown>
  if (typeof obj.sessionId === 'string') return obj.sessionId
  if (typeof obj.session === 'object' && obj.session !== null) {
    const session = obj.session as Record<string, unknown>
    if (typeof session.id === 'string') return session.id
  }
  if (typeof obj.agent === 'object' && obj.agent !== null) {
    const agent = obj.agent as Record<string, unknown>
    if (typeof agent.id === 'string') return agent.id
  }
  return undefined
}

export interface DshPluginConfig extends WakeupPluginConfig {
  readonly delegationDrivers?: readonly DelegationDriver[]
  /** Optional Unix socket path of a central `noema daemon` to connect as a thin client. */
  readonly daemonSocketPath?: string
}

/**
 * Mounts DSH as a thin persistent client of the central `noema daemon` over Unix socket IPC.
 * Forwards tool calls and `turn/end` events to the central daemon while handling reverse
 * `host/dispatch` calls natively via `DshSessionDispatcher`.
 */
export function mountDshDaemonClient(
  ctx: DshContext,
  options: {
    readonly daemonSocketPath: string
    readonly hostId?: string
    readonly callerDelegationId?: string
  },
): { readonly ready: Promise<DaemonHostConnection> } {
  const initialController =
    ctx.get !== undefined
      ? (ctx.get('sessionController') as DshSessionController | undefined)
      : ctx.inject === undefined
        ? ctx.sessionController
        : undefined
  const dispatcher = new DshSessionDispatcher(ctx.agents, initialController)
  if (ctx.inject !== undefined) {
    ctx.inject(['sessionController'], (webCtx) => {
      webCtx.effect(() => {
        dispatcher.setSessionController(webCtx.sessionController)
        return () => {
          dispatcher.setSessionController(undefined)
        }
      }, 'noema-harness daemon sessionController binding')
    })
  }

  const hostId = options.hostId ?? 'dsh'
  const callerDelegationId =
    options.callerDelegationId ?? (process.env.NOEMA_CALLER_DELEGATION_ID?.trim() || undefined)
  const conn = new DaemonHostConnection(options.daemonSocketPath, hostId, {
    inject: (sessionId, text, meta) =>
      dispatcher.inject({ kind: 'session', sessionId }, text, {
        ...meta,
        triggerKind: meta.triggerKind as 'timer' | 'turn_end' | 'event' | 'manual' | 'dry_run',
      }),
    wakeup: (sessionId, mode, text, meta) =>
      dispatcher.wakeup({ kind: 'session', sessionId }, mode, text, {
        ...meta,
        triggerKind: meta.triggerKind as 'timer' | 'turn_end' | 'event' | 'manual' | 'dry_run',
      }),
  })

  let disposed = false
  let unregisterTools: (() => void) | undefined
  const eventUnsubscribers: Array<() => void> = []
  const pendingTurnEndSessions = new Set<string>()

  const notifyTurnEnd = (sessionId: string) => {
    if (pendingTurnEndSessions.has(sessionId)) return
    pendingTurnEndSessions.add(sessionId)
    queueMicrotask(() => {
      pendingTurnEndSessions.delete(sessionId)
    })
    void conn.request('session/turn-end', { sessionId }).catch(() => {})
  }

  const ready = (async () => {
    await conn.connect()
    if (disposed) {
      conn.close()
      throw new Error('Daemon client disposed before initialization completed')
    }
    unregisterTools = registerDaemonProxyTools(ctx.tools, conn, {
      ...(callerDelegationId === undefined ? {} : { callerDelegationId }),
    })
    if (ctx.on !== undefined) {
      eventUnsubscribers.push(
        ctx.on('turn/end', (payload) => {
          const sessionId = extractTurnEndSessionId(payload)
          if (sessionId !== undefined) notifyTurnEnd(sessionId)
        }),
      )
      eventUnsubscribers.push(
        ctx.on('session/event', (sessionOrPayload, maybeEvent) => {
          const event = (maybeEvent ?? sessionOrPayload) as Record<string, unknown> | undefined
          if (event?.type !== 'turn/end') return
          const sessionId =
            extractTurnEndSessionId(sessionOrPayload) ?? extractTurnEndSessionId(event)
          if (sessionId !== undefined) notifyTurnEnd(sessionId)
        }),
      )
    }
    return conn
  })()

  ctx.effect(
    () => async () => {
      disposed = true
      for (const unsub of eventUnsubscribers) unsub()
      eventUnsubscribers.length = 0
      unregisterTools?.()
      unregisterTools = undefined
      conn.close()
    },
    'noema-harness daemon client lifecycle',
  )

  return { ready }
}

export interface CordisPluginHandle {
  readonly ready: Promise<WakeupService>
}

/**
 * Mounts the autonomous wakeup and cross-harness delegation plugin onto a DSH Cordis Context.
 */
export function mountCordisPlugin(
  ctx: DshContext,
  config: DshPluginConfig = {},
): CordisPluginHandle {
  const logger = createCordisLogger(ctx)
  // Never read un-injected `ctx.sessionController` directly on a strict Cordis Context proxy;
  // use `ctx.get('sessionController')` for initial lookup and `ctx.inject(['sessionController'], ...)`
  // for reactive lifecycle binding.
  const initialController =
    ctx.get !== undefined
      ? (ctx.get('sessionController') as DshSessionController | undefined)
      : ctx.inject === undefined
        ? ctx.sessionController
        : undefined
  const dispatcher = new DshSessionDispatcher(ctx.agents, initialController)

  if (ctx.inject !== undefined) {
    ctx.inject(['sessionController'], (webCtx) => {
      webCtx.effect(() => {
        dispatcher.setSessionController(webCtx.sessionController)
        return () => {
          dispatcher.setSessionController(undefined)
        }
      }, 'noema-harness sessionController binding')
    })
  }

  let domainHandle: DshStorageDomainHandle | undefined
  let serviceInstance: WakeupService | undefined
  let delegationInstance: DelegationService | undefined
  let unregisterTools: (() => void) | undefined
  let disposeWakeupProvide: (() => void) | undefined
  let disposeDelegationProvide: (() => void) | undefined
  let disposed = false
  const eventUnsubscribers: Array<() => void> = []
  const pendingTurnEndSessions = new Set<string>()

  const notifyTurnEnd = (service: WakeupService, sessionId: string) => {
    if (pendingTurnEndSessions.has(sessionId)) return
    pendingTurnEndSessions.add(sessionId)
    queueMicrotask(() => {
      pendingTurnEndSessions.delete(sessionId)
    })
    void service.onSessionTurnEnd(sessionId)
  }

  const ready = (async (): Promise<WakeupService> => {
    let repository: WakeupRepository
    if (ctx.storageDomain !== undefined) {
      const opened = await ctx.storageDomain.open(WAKEUP_DOMAIN_SPEC)
      if (disposed) {
        await opened.close()
        throw new Error('Plugin disposed before initialization completed')
      }
      domainHandle = opened
      repository = new StorageDomainWakeupRepository(opened)
    } else {
      logger.warn('ctx.storageDomain is unavailable; falling back to in-memory repository')
      repository = new InMemoryWakeupRepository()
    }

    const fsPort = new LocalFileSystemPort(config.defaultScriptsDir ?? defaultDshScriptsDir())
    const service = new WakeupService({
      repository,
      runner: new ChildProcessScriptRunner(),
      streamFactory: new ChildProcessStreamFactory(),
      dispatcher,
      fs: fsPort,
      config,
      logger,
    })

    const delegation = new DelegationService({
      repository,
      wakeupService: service,
      fs: fsPort,
      drivers: config.delegationDrivers ?? createDefaultDelegationDrivers(),
      logger,
    })

    if (disposed) {
      await delegation.dispose()
      await service.dispose()
      if (domainHandle !== undefined) {
        await domainHandle.close()
        domainHandle = undefined
      }
      throw new Error('Plugin disposed before initialization completed')
    }

    serviceInstance = service
    delegationInstance = delegation
    if (ctx.provide !== undefined) {
      disposeWakeupProvide = ctx.provide('wakeup', service)
      disposeDelegationProvide = ctx.provide('delegation', delegation)
    }

    unregisterTools = registerWakeupTools(ctx.tools, service, delegation)

    if (ctx.on !== undefined) {
      eventUnsubscribers.push(
        ctx.on('turn/end', (payload) => {
          const sessionId = extractTurnEndSessionId(payload)
          if (sessionId !== undefined) {
            notifyTurnEnd(service, sessionId)
          }
        }),
      )
      eventUnsubscribers.push(
        ctx.on('session/event', (sessionOrPayload, maybeEvent) => {
          const event = (maybeEvent ?? sessionOrPayload) as Record<string, unknown> | undefined
          if (event?.type !== 'turn/end') return
          const sessionId =
            extractTurnEndSessionId(sessionOrPayload) ?? extractTurnEndSessionId(event)
          if (sessionId !== undefined) {
            notifyTurnEnd(service, sessionId)
          }
        }),
      )
    }

    await service.start()
    await delegation.start()
    return service
  })()

  ctx.effect(
    () => async () => {
      disposed = true
      const activeService = serviceInstance ?? (await ready.catch(() => undefined))

      for (const unsub of eventUnsubscribers) {
        unsub()
      }
      eventUnsubscribers.length = 0
      unregisterTools?.()
      unregisterTools = undefined

      if (delegationInstance !== undefined) {
        await delegationInstance.dispose()
        delegationInstance = undefined
      }
      if (activeService !== undefined) {
        await activeService.dispose()
      }
      if (domainHandle !== undefined) {
        await domainHandle.close()
        domainHandle = undefined
      }
      disposeDelegationProvide?.()
      disposeDelegationProvide = undefined
      disposeWakeupProvide?.()
      disposeWakeupProvide = undefined
    },
    'noema-harness lifecycle',
  )

  return { ready }
}
