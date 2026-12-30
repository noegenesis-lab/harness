import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  type CanonicalToolSpec,
  ChildProcessScriptRunner,
  ChildProcessStreamFactory,
  createDefaultDelegationDrivers,
  createHarnessToolSpecs,
  DaemonHostConnection,
  type DelegationDriver,
  DelegationService,
  harnessToolMetadata,
  JsonFileWakeupRepository,
  LocalFileSystemPort,
  type Logger,
  type WakeupPluginConfig,
  type WakeupRepository,
  WakeupService,
} from '@noegenesis/harness-core'
import type { PiExtensionAPI, PiExtensionContext } from './pi-host-types.js'
import { PiSessionDispatcher } from './pi-session-dispatcher.js'

export interface PiWakeupExtensionOptions extends WakeupPluginConfig {
  /** Custom path to the atomic JSON persistence file. */
  readonly stateFilePath?: string
  /** Optional custom repository override (useful for testing). */
  readonly repository?: WakeupRepository
  /** Optional custom delegation drivers override (defaults to PiRpcDriver + CustomCliDriver). */
  readonly delegationDrivers?: readonly DelegationDriver[]
  /** Default session identifier used when Pi context omits sessionId. */
  readonly defaultSessionId?: string
  readonly logger?: Logger
}

export interface PiExtensionHandle {
  readonly ready: Promise<WakeupService>
}

function defaultPiStateFilePath(): string {
  if (process.env.NOEMA_WAKEUP_STATE_FILE) {
    return process.env.NOEMA_WAKEUP_STATE_FILE
  }
  return join(homedir(), '.pi', 'agent', 'noema-wakeup', 'state.json')
}

function defaultPiScriptsDir(): string {
  if (process.env.NOEMA_WAKEUP_SCRIPTS_DIR) {
    return process.env.NOEMA_WAKEUP_SCRIPTS_DIR
  }
  return join(homedir(), '.pi', 'agent', 'noema-wakeup', 'scripts')
}

/**
 * Mounts the autonomous wakeup engine onto a Pi Coding Agent ExtensionAPI instance.
 */
export function mountPiExtension(
  pi: PiExtensionAPI,
  options: PiWakeupExtensionOptions = {},
): PiExtensionHandle {
  let activeSessionId = options.defaultSessionId ?? 'pi-session'
  let serviceInstance: WakeupService | undefined
  let delegationInstance: DelegationService | undefined
  let cachedToolSpecs: Map<string, CanonicalToolSpec> | undefined

  const syncSessionId = (ctx?: PiExtensionContext) => {
    if (ctx?.sessionId !== undefined && ctx.sessionId.length > 0) {
      activeSessionId = ctx.sessionId
    }
  }

  const dispatcher = new PiSessionDispatcher(pi, () => activeSessionId)
  const scriptsDir = options.defaultScriptsDir ?? defaultPiScriptsDir()

  const ready = (async (): Promise<WakeupService> => {
    const repository =
      options.repository ??
      (await JsonFileWakeupRepository.open(options.stateFilePath ?? defaultPiStateFilePath()))

    const fsPort = new LocalFileSystemPort(scriptsDir)
    const service = new WakeupService({
      repository,
      runner: new ChildProcessScriptRunner(),
      streamFactory: new ChildProcessStreamFactory(),
      dispatcher,
      fs: fsPort,
      config: options,
      ...(options.logger === undefined ? {} : { logger: options.logger }),
    })
    const delegation = new DelegationService({
      repository,
      wakeupService: service,
      fs: fsPort,
      drivers: options.delegationDrivers ?? createDefaultDelegationDrivers(),
      ...(options.logger === undefined ? {} : { logger: options.logger }),
    })
    serviceInstance = service
    delegationInstance = delegation
    cachedToolSpecs = new Map(createHarnessToolSpecs(service, delegation).map((s) => [s.name, s]))
    await service.start()
    await delegation.start()
    return service
  })()

  // Register tools synchronously at extension init; each execution awaits `ready`.
  for (const template of harnessToolMetadata) {
    pi.registerTool({
      name: template.name,
      label: template.label,
      description: template.description,
      parameters: template.parameters,
      async execute(_toolCallId, params, signal, _onUpdate, ctx?: PiExtensionContext) {
        syncSessionId(ctx)
        await ready
        const liveSpec = cachedToolSpecs?.get(template.name)
        if (liveSpec === undefined) {
          throw new Error(`Tool "${template.name}" unavailable`)
        }
        const result = await liveSpec.execute(params, {
          sessionId: activeSessionId,
          ...(signal === undefined ? {} : { signal }),
        })
        return {
          content: [{ type: 'text', text: JSON.stringify(result) }],
          details: result,
        }
      },
    })
  }

  pi.on('session_start', (_event, ctx) => {
    syncSessionId(ctx)
  })

  pi.on('session_switch', (_event, ctx) => {
    syncSessionId(ctx)
  })

  pi.on('agent_end', async (_event, ctx) => {
    syncSessionId(ctx)
    const service = serviceInstance ?? (await ready.catch(() => undefined))
    if (service !== undefined) {
      await service.onSessionTurnEnd(activeSessionId)
    }
  })

  pi.on('session_shutdown', async () => {
    const service = serviceInstance ?? (await ready.catch(() => undefined))
    if (delegationInstance !== undefined) {
      await delegationInstance.dispose()
    }
    if (service !== undefined) {
      await service.dispose()
    }
  })

  return { ready }
}

/**
 * Mounts Pi as a thin persistent client of the central `noema daemon` over Unix socket IPC.
 * Forwards tool calls and `agent_end` events to the central daemon while handling reverse
 * `host/dispatch` requests natively via `PiSessionDispatcher`.
 */
export function mountPiDaemonClient(
  pi: PiExtensionAPI,
  options: {
    readonly daemonSocketPath: string
    readonly hostId?: string
    readonly defaultSessionId?: string
    readonly callerDelegationId?: string
  },
): { readonly ready: Promise<DaemonHostConnection> } {
  let activeSessionId = options.defaultSessionId ?? 'pi-session'
  const hostId = options.hostId ?? 'pi'
  const callerDelegationId =
    options.callerDelegationId ?? (process.env.NOEMA_CALLER_DELEGATION_ID?.trim() || undefined)

  const syncSessionId = (ctx?: PiExtensionContext) => {
    if (ctx?.sessionId !== undefined && ctx.sessionId.length > 0) {
      activeSessionId = ctx.sessionId
    }
  }

  const dispatcher = new PiSessionDispatcher(pi, () => activeSessionId)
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

  const ready = conn.connect().then(() => conn)

  for (const template of harnessToolMetadata) {
    pi.registerTool({
      name: template.name,
      label: template.label,
      description: template.description,
      parameters: template.parameters,
      async execute(_toolCallId, params, _signal, _onUpdate, ctx?: PiExtensionContext) {
        syncSessionId(ctx)
        await ready
        const result = await conn.request('tool/call', {
          name: template.name,
          args: params,
          sessionId: activeSessionId,
          callerHost: 'pi',
          ...(callerDelegationId === undefined ? {} : { callerDelegationId }),
        })
        return {
          content: [{ type: 'text', text: JSON.stringify(result) }],
          details: result,
        }
      },
    })
  }

  pi.on('session_start', (_event, ctx) => {
    syncSessionId(ctx)
  })
  pi.on('session_switch', (_event, ctx) => {
    syncSessionId(ctx)
  })
  pi.on('agent_end', async (_event, ctx) => {
    syncSessionId(ctx)
    try {
      await ready
      await conn.request('session/turn-end', { sessionId: activeSessionId })
    } catch {
      // Fail open when central daemon is offline.
    }
  })
  pi.on('session_shutdown', async () => {
    conn.close()
  })

  return { ready }
}

/** Create a customized Pi extension function with explicit options. */
export function createPiWakeupExtension(
  options: PiWakeupExtensionOptions & { readonly daemonSocketPath?: string } = {},
) {
  return function piWakeupExtension(pi: PiExtensionAPI): void {
    const daemonSocketPath =
      options.daemonSocketPath?.trim() || process.env.NOEMA_DAEMON_SOCKET?.trim()
    if (daemonSocketPath) {
      const { ready } = mountPiDaemonClient(pi, {
        daemonSocketPath,
        ...(options.defaultSessionId === undefined
          ? {}
          : { defaultSessionId: options.defaultSessionId }),
      })
      ready.catch((error: unknown) => {
        options.logger?.error(
          `[noema-harness] Pi daemon client startup failed: ${error instanceof Error ? error.message : String(error)}`,
        )
      })
      return
    }
    const { ready } = mountPiExtension(pi, options)
    ready.catch((error: unknown) => {
      options.logger?.error(
        `[noema-harness] Pi extension startup failed: ${error instanceof Error ? error.message : String(error)}`,
      )
    })
  }
}

/** Default Pi Coding Agent extension entry point. */
export default function piWakeupExtension(pi: PiExtensionAPI): void {
  const daemonSocketPath = process.env.NOEMA_DAEMON_SOCKET?.trim()
  if (daemonSocketPath) {
    const { ready } = mountPiDaemonClient(pi, { daemonSocketPath })
    ready.catch(() => {})
    return
  }
  const { ready } = mountPiExtension(pi)
  ready.catch(() => {})
}
