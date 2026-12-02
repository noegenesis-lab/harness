import type { WakeupPluginConfig } from '@noegenesis/harness-core'
import { mountCordisPlugin } from './cordis-plugin.js'
import type { DshContext } from './dsh-host-types.js'

export const name = 'noema-harness'
export const inject = ['agents', 'tools'] as const

export function apply(ctx: DshContext, config: WakeupPluginConfig = {}): void {
  mountCordisPlugin(ctx, config)
}

export * from '@noegenesis/harness-core'
export * from './cordis-plugin.js'
export * from './dsh-host-types.js'
export * from './dsh-session-dispatcher.js'
export * from './dsh-tools.js'
export * from './storage-domain-repo.js'
