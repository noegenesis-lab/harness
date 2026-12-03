import {
  createHarnessToolSpecs,
  type DelegationService,
  type WakeupService,
} from '@noegenesis/harness-core'
import type { DshContentBlock, DshJsonSchemaNode, DshToolsService } from './dsh-host-types.js'

const OPEN_OBJECT_SCHEMA: DshJsonSchemaNode = {
  type: 'object',
  additionalProperties: true,
}

function renderJson(_args: unknown, value: unknown): DshContentBlock[] {
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
}

/**
 * Registers the canonical wakeup (`wakeup_*`) and delegation (`delegate_*`) tools onto DSH `ctx.tools`.
 */
export function registerWakeupTools(
  tools: DshToolsService,
  service: WakeupService,
  delegationService?: DelegationService,
): () => void {
  const specs = createHarnessToolSpecs(service, delegationService)
  const disposers = specs.map((spec) =>
    tools.register({
      name: spec.name,
      description: spec.description,
      parameters: spec.parameters,
      output: { schema: OPEN_OBJECT_SCHEMA, render: renderJson },
      isConcurrencySafe: () => spec.concurrencySafe,
      execute(rawArgs, exec) {
        const sessionId = exec.agent?.session.id ?? exec.agent?.id
        return spec.execute(rawArgs, {
          ...(sessionId === undefined ? {} : { sessionId }),
          signal: exec.signal,
        })
      },
    }),
  )
  return () => {
    for (const dispose of disposers) {
      dispose()
    }
  }
}
