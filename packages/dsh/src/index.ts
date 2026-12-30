import { type DshPluginConfig, mountCordisPlugin, mountDshDaemonClient } from './cordis-plugin.js'
import type { DshContext } from './dsh-host-types.js'

export const name = 'noema-harness'
export const inject = ['agents', 'tools', 'storageDomain'] as const

export async function apply(ctx: DshContext, config: DshPluginConfig = {}): Promise<void> {
  const daemonSocketPath =
    config.daemonSocketPath?.trim() || process.env.NOEMA_DAEMON_SOCKET?.trim()
  if (daemonSocketPath) {
    const { ready } = mountDshDaemonClient(ctx, { daemonSocketPath })
    await ready
    return
  }
  const { ready } = mountCordisPlugin(ctx, config)
  await ready
}

export * from '@noegenesis/harness-core'
export * from './cordis-plugin.js'
export * from './dsh-host-types.js'
export * from './dsh-session-dispatcher.js'
export * from './dsh-tools.js'
export * from './storage-domain-repo.js'
