import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  ChildProcessScriptRunner,
  ChildProcessStreamFactory,
  InMemoryWakeupRepository,
  LocalFileSystemPort,
  type Logger,
  type WakeupPluginConfig,
  type WakeupRepository,
  WakeupService,
} from '@noegenesis/harness-core'
import type { DshContext, DshSessionController, DshStorageDomainHandle } from './dsh-host-types.js'
import { DshSessionDispatcher } from './dsh-session-dispatcher.js'
import { registerWakeupTools } from './dsh-tools.js'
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

export interface CordisPluginHandle {
  readonly ready: Promise<WakeupService>
}

/**
 * Mounts the autonomous wakeup plugin onto a DSH Cordis Context.
 */
export function mountCordisPlugin(
  ctx: DshContext,
  config: WakeupPluginConfig = {},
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
  let unregisterTools: (() => void) | undefined
  let disposeWakeupProvide: (() => void) | undefined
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

    const service = new WakeupService({
      repository,
      runner: new ChildProcessScriptRunner(),
      streamFactory: new ChildProcessStreamFactory(),
      dispatcher,
      fs: new LocalFileSystemPort(config.defaultScriptsDir ?? defaultDshScriptsDir()),
      config,
      logger,
    })

    if (disposed) {
      await service.dispose()
      if (domainHandle !== undefined) {
        await domainHandle.close()
        domainHandle = undefined
      }
      throw new Error('Plugin disposed before initialization completed')
    }

    serviceInstance = service
    if (ctx.provide !== undefined) {
      disposeWakeupProvide = ctx.provide('wakeup', service)
    }

    unregisterTools = registerWakeupTools(ctx.tools, service)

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

      if (activeService !== undefined) {
        await activeService.dispose()
      }
      if (domainHandle !== undefined) {
        await domainHandle.close()
        domainHandle = undefined
      }
      disposeWakeupProvide?.()
      disposeWakeupProvide = undefined
    },
    'noema-harness lifecycle',
  )

  return { ready }
}
