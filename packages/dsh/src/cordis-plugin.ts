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
  const dispatcher = new DshSessionDispatcher(
    ctx.agents,
    ctx.sessionController ?? (ctx.get?.('sessionController') as DshSessionController | undefined),
  )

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
  const eventUnsubscribers: Array<() => void> = []

  const ready = (async (): Promise<WakeupService> => {
    let repository: WakeupRepository
    if (ctx.storageDomain !== undefined) {
      domainHandle = await ctx.storageDomain.open(WAKEUP_DOMAIN_SPEC)
      repository = new StorageDomainWakeupRepository(domainHandle)
    } else {
      logger.warn('ctx.storageDomain is unavailable; falling back to in-memory repository')
      repository = new InMemoryWakeupRepository()
    }

    const service = new WakeupService({
      repository,
      runner: new ChildProcessScriptRunner(),
      streamFactory: new ChildProcessStreamFactory(),
      dispatcher,
      fs: new LocalFileSystemPort(config.defaultScriptsDir),
      config,
      logger,
    })
    serviceInstance = service
    ;(ctx as unknown as Record<string, unknown>).wakeup = service

    unregisterTools = registerWakeupTools(ctx.tools, service)

    if (ctx.on !== undefined) {
      eventUnsubscribers.push(
        ctx.on('turn/end', (payload) => {
          const sessionId = extractTurnEndSessionId(payload)
          if (sessionId !== undefined) {
            void service.onSessionTurnEnd(sessionId)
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
            void service.onSessionTurnEnd(sessionId)
          }
        }),
      )
    }

    await service.start()
    return service
  })()

  ctx.effect(
    () => async () => {
      for (const unsub of eventUnsubscribers) {
        unsub()
      }
      eventUnsubscribers.length = 0
      unregisterTools?.()
      unregisterTools = undefined

      const activeService = serviceInstance ?? (await ready.catch(() => undefined))
      if (activeService !== undefined) {
        await activeService.dispose()
      }
      if (domainHandle !== undefined) {
        await domainHandle.close()
        domainHandle = undefined
      }
      if ((ctx as unknown as Record<string, unknown>).wakeup === activeService) {
        delete (ctx as unknown as Record<string, unknown>).wakeup
      }
    },
    'noema-harness lifecycle',
  )

  return { ready }
}
