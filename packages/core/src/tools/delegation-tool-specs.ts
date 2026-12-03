import type {
  CustomCliProtocol,
  DelegationHarness,
  DelegationNotifyMode,
  DelegationSendMode,
  DelegationStatus,
} from '../domain/types.js'
import type { DelegationService } from '../services/delegation-service.js'
import type { WakeupService } from '../services/wakeup-service.js'
import { type CanonicalToolSpec, createWakeupToolSpecs } from './tool-specs.js'

const HARNESS_VALUES: readonly DelegationHarness[] = ['pi', 'agy', 'dsh', 'custom']
const NOTIFY_VALUES: readonly DelegationNotifyMode[] = ['on_turn', 'on_group_settled', 'manual']
const SEND_MODE_VALUES: readonly DelegationSendMode[] = ['prompt', 'steer', 'followup']
const CUSTOM_PROTOCOL_VALUES: readonly CustomCliProtocol[] = ['jsonl', 'oneshot']
const STATUS_VALUES: readonly DelegationStatus[] = [
  'starting',
  'running',
  'idle',
  'closed',
  'cancelled',
  'failed',
]

function asObj(raw: unknown, label: string): Record<string, unknown> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error(`${label} must be an object`)
  }
  return raw as Record<string, unknown>
}

function asOptionalString(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new Error(`${label} must be a string`)
  return value
}

function asOptionalStringArray(value: unknown, label: string): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new Error(`${label} must be an array of strings`)
  }
  return value as string[]
}

/**
 * Builds the three orthogonal cross-harness delegation tools (`delegate_spawn`,
 * `delegate_send`, `delegate_manage`) backed by `DelegationService`.
 */
export function createDelegationToolSpecs(
  service: DelegationService,
): readonly CanonicalToolSpec[] {
  return [
    {
      name: 'delegate_spawn',
      label: 'Spawn delegated subagent',
      description:
        'Spawn a persistent, multi-turn subagent on the specified harness (pi, agy, dsh, or custom CLI) and submit its initial prompt asynchronously. Returns immediately without blocking; child turn settlements arrive via ContextEvents and wakeup rules.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['harness', 'prompt'],
        properties: {
          harness: {
            type: 'string',
            enum: HARNESS_VALUES,
            description: 'Target harness driver to run the delegated subagent.',
          },
          prompt: {
            type: 'string',
            description: 'Initial task instruction sent to the delegated subagent.',
          },
          name: {
            type: 'string',
            description: 'Short human-readable role or task name for this delegation.',
          },
          groupId: {
            type: 'string',
            description:
              'Optional group identifier for parallel fan-out aggregation (required when notify="on_group_settled").',
          },
          cwd: {
            type: 'string',
            description: 'Working directory for the delegated subagent (defaults to host cwd).',
          },
          model: {
            type: 'string',
            description: 'Optional model identifier passed to the target harness.',
          },
          extraArgs: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional extra CLI arguments forwarded to the target harness.',
          },
          customCommand: {
            type: 'array',
            items: { type: 'string' },
            description:
              'Command argv array when harness="custom" (supports {{prompt}} and {{sessionId}} placeholders in oneshot mode).',
          },
          customProtocol: {
            type: 'string',
            enum: CUSTOM_PROTOCOL_VALUES,
            description:
              'Protocol for harness="custom": "jsonl" (long-lived NDJSON stdin/stdout, default) or "oneshot" (per-turn invocation).',
          },
          notify: {
            type: 'string',
            enum: NOTIFY_VALUES,
            description:
              'Notification rule mode: "on_turn" (default, wakes parent after each settled turn), "on_group_settled" (stages partial results and wakes parent once all tasks in groupId settle), or "manual" (emit ContextEvent only).',
          },
          resumeSessionId: {
            type: 'string',
            description: 'Optional remote harness session/conversation ID to resume directly.',
          },
          parentSessionId: {
            type: 'string',
            description:
              'Override parent session ID for rule routing (defaults to active calling session).',
          },
        },
      },
      concurrencySafe: false,
      async execute(rawArgs, context) {
        const args = asObj(rawArgs, 'args')
        const harness = String(args.harness) as DelegationHarness
        if (!HARNESS_VALUES.includes(harness)) {
          throw new Error(`harness must be one of: ${HARNESS_VALUES.join(', ')}`)
        }
        const prompt = asOptionalString(args.prompt, 'prompt')
        if (prompt === undefined || prompt.trim().length === 0) {
          throw new Error('prompt must be a non-empty string')
        }
        const parentSessionId =
          asOptionalString(args.parentSessionId, 'parentSessionId') ?? context.sessionId
        if (parentSessionId === undefined || parentSessionId.trim().length === 0) {
          throw new Error('parentSessionId is required when no active calling session is present')
        }

        const name = asOptionalString(args.name, 'name')
        const groupId = asOptionalString(args.groupId, 'groupId')
        const cwd = asOptionalString(args.cwd, 'cwd')
        const model = asOptionalString(args.model, 'model')
        const extraArgs = asOptionalStringArray(args.extraArgs, 'extraArgs')
        const customCommand = asOptionalStringArray(args.customCommand, 'customCommand')
        const customProtocol = asOptionalString(args.customProtocol, 'customProtocol') as
          | CustomCliProtocol
          | undefined
        if (customProtocol !== undefined && !CUSTOM_PROTOCOL_VALUES.includes(customProtocol)) {
          throw new Error(`customProtocol must be one of: ${CUSTOM_PROTOCOL_VALUES.join(', ')}`)
        }
        const notify = asOptionalString(args.notify, 'notify') as DelegationNotifyMode | undefined
        if (notify !== undefined && !NOTIFY_VALUES.includes(notify)) {
          throw new Error(`notify must be one of: ${NOTIFY_VALUES.join(', ')}`)
        }
        const resumeSessionId = asOptionalString(args.resumeSessionId, 'resumeSessionId')

        return service.spawn({
          parentSessionId,
          harness,
          prompt,
          ...(name === undefined ? {} : { name }),
          ...(groupId === undefined ? {} : { groupId }),
          ...(cwd === undefined ? {} : { cwd }),
          ...(model === undefined ? {} : { model }),
          ...(extraArgs === undefined ? {} : { extraArgs }),
          ...(customCommand === undefined ? {} : { customCommand }),
          ...(customProtocol === undefined ? {} : { customProtocol }),
          ...(notify === undefined ? {} : { notify }),
          ...(resumeSessionId === undefined ? {} : { resumeSessionId }),
        })
      },
    },
    {
      name: 'delegate_send',
      label: 'Send message to delegated subagent',
      description:
        'Send a follow-up prompt or steering instruction to an existing delegated subagent for multi-turn interaction. Automatically cold-resumes idle delegations with a saved remoteSessionId after host restarts.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['delegationId', 'message'],
        properties: {
          delegationId: {
            type: 'string',
            description: 'Identifier of the target delegation returned by delegate_spawn.',
          },
          message: {
            type: 'string',
            description: 'Follow-up instruction, answer, or steering message for the subagent.',
          },
          mode: {
            type: 'string',
            enum: SEND_MODE_VALUES,
            description:
              'Delivery mode: "prompt" (default when idle), "followup" (queue after current turn), or "steer" (intervene mid-run when supported).',
          },
        },
      },
      concurrencySafe: false,
      async execute(rawArgs) {
        const args = asObj(rawArgs, 'args')
        const delegationId = asOptionalString(args.delegationId, 'delegationId')
        if (delegationId === undefined || delegationId.trim().length === 0) {
          throw new Error('delegationId must be a non-empty string')
        }
        const message = asOptionalString(args.message, 'message')
        if (message === undefined || message.trim().length === 0) {
          throw new Error('message must be a non-empty string')
        }
        const mode = asOptionalString(args.mode, 'mode') as DelegationSendMode | undefined
        if (mode !== undefined && !SEND_MODE_VALUES.includes(mode)) {
          throw new Error(`mode must be one of: ${SEND_MODE_VALUES.join(', ')}`)
        }
        return service.send({
          delegationId,
          message,
          ...(mode === undefined ? {} : { mode }),
        })
      },
    },
    {
      name: 'delegate_manage',
      label: 'Manage delegated subagents',
      description:
        'Inspect, read full turn outputs, abort the active turn, or close/cancel persistent delegated subagents.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['action'],
        properties: {
          action: {
            type: 'string',
            enum: ['list', 'get', 'read_output', 'abort', 'close', 'cancel'],
            description: 'Operation to perform on delegations.',
          },
          delegationId: {
            type: 'string',
            description:
              'Delegation identifier (required for get, read_output, abort, close, cancel).',
          },
          turnIndex: {
            type: 'integer',
            description:
              'Optional 1-based turn index for action="read_output" (defaults to latest).',
          },
          groupId: {
            type: 'string',
            description: 'Optional group filter for action="list".',
          },
          status: {
            type: 'string',
            enum: STATUS_VALUES,
            description: 'Optional status filter for action="list".',
          },
        },
      },
      concurrencySafe: false,
      async execute(rawArgs) {
        const args = asObj(rawArgs, 'args')
        const action = String(args.action)

        if (action === 'list') {
          const groupId = asOptionalString(args.groupId, 'groupId')
          const status = asOptionalString(args.status, 'status') as DelegationStatus | undefined
          if (status !== undefined && !STATUS_VALUES.includes(status)) {
            throw new Error(`status must be one of: ${STATUS_VALUES.join(', ')}`)
          }
          return {
            supportedHarnesses: service.listSupportedHarnesses(),
            delegations: service.listDelegations({
              ...(groupId === undefined ? {} : { groupId }),
              ...(status === undefined ? {} : { status }),
            }),
          }
        }

        const delegationId = asOptionalString(args.delegationId, 'delegationId')
        if (delegationId === undefined || delegationId.trim().length === 0) {
          throw new Error(`delegationId is required for action=${action}`)
        }

        if (action === 'get') {
          const record = service.getDelegation(delegationId)
          if (record === undefined) {
            throw new Error(`Delegation "${delegationId}" not found`)
          }
          return { delegation: record }
        }

        if (action === 'read_output') {
          const turnIndex = args.turnIndex
          if (
            turnIndex !== undefined &&
            (typeof turnIndex !== 'number' || !Number.isInteger(turnIndex) || turnIndex <= 0)
          ) {
            throw new Error('turnIndex must be a positive integer')
          }
          return service.readOutput(delegationId, turnIndex)
        }

        if (action === 'abort') {
          return { delegation: await service.abort(delegationId) }
        }

        if (action === 'close') {
          return { delegation: await service.close(delegationId, false) }
        }

        if (action === 'cancel') {
          return { delegation: await service.close(delegationId, true) }
        }

        throw new Error(`Unsupported delegate_manage action "${action}"`)
      },
    },
  ]
}

/**
 * Convenience helper combining the 6 `wakeup_*` tools and 3 `delegate_*` tools
 * when a host mounts both `WakeupService` and `DelegationService`.
 */
export function createHarnessToolSpecs(
  wakeupService: WakeupService,
  delegationService?: DelegationService,
): readonly CanonicalToolSpec[] {
  const wakeupSpecs = createWakeupToolSpecs(wakeupService)
  if (delegationService === undefined) {
    return wakeupSpecs
  }
  return [...wakeupSpecs, ...createDelegationToolSpecs(delegationService)]
}
