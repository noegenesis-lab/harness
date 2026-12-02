import { mountCordisPlugin } from './adapters/cordis-plugin.ts'
import type { DshContext } from './adapters/dsh-host-types.ts'
import type { WakeupPluginConfig } from './domain/types.ts'

export const name = 'noema-harness'
export const inject = ['agents', 'tools'] as const

export function apply(ctx: DshContext, config: WakeupPluginConfig = {}): void {
  mountCordisPlugin(ctx, config)
}

export * from './adapters/child-process-runner.ts'
export * from './adapters/child-process-stream.ts'
export * from './adapters/cordis-plugin.ts'
export * from './adapters/dsh-host-types.ts'
export * from './adapters/dsh-session-dispatcher.ts'
export * from './adapters/dsh-tools.ts'
export * from './adapters/local-file-system.ts'
export * from './adapters/storage-domain-repo.ts'
export * from './domain/context-composer.ts'
export * from './domain/decision.ts'
export * from './domain/guards.ts'
export * from './domain/matching.ts'
export * from './domain/schedule.ts'
export * from './domain/schema.ts'
export * from './domain/types.ts'
export * from './services/ports.ts'
export * from './services/stream-manager.ts'
export * from './services/wakeup-service.ts'
