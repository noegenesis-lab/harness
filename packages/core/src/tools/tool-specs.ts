import { parseRuleDriver, parseRuleTarget, parseScriptRef } from '../domain/schema.js'
import type {
  ContextEventInput,
  ContextProviderBinding,
  RuleDriver,
  RuleLimits,
  RuleTarget,
  ScriptKind,
  StreamParseMode,
} from '../domain/types.js'
import type { WakeupService } from '../services/wakeup-service.js'

export type JsonSchemaScalar = string | number | boolean | null
export type JsonSchemaType =
  | 'object'
  | 'array'
  | 'string'
  | 'number'
  | 'integer'
  | 'boolean'
  | 'null'

/**
 * Portable JSON Schema subset compatible with DSH (`assertSupportedJsonSchema`),
 * Pi Agent (TypeBox/JSON Schema), and MCP tool schemas.
 */
export interface ToolJsonSchemaNode {
  readonly type?: JsonSchemaType
  readonly oneOf?: readonly ToolJsonSchemaNode[]
  readonly properties?: Readonly<Record<string, ToolJsonSchemaNode>>
  readonly required?: readonly string[]
  readonly additionalProperties?: boolean
  readonly items?: ToolJsonSchemaNode
  readonly enum?: readonly JsonSchemaScalar[]
  readonly const?: JsonSchemaScalar
  readonly description?: string
  readonly title?: string
}

export interface ToolExecutionContext {
  readonly sessionId?: string
  readonly signal?: AbortSignal
}

export interface CanonicalToolSpec {
  readonly name: string
  readonly label: string
  readonly description: string
  readonly parameters: ToolJsonSchemaNode & { readonly type: 'object' }
  readonly concurrencySafe: boolean
  execute(rawArgs: unknown, context: ToolExecutionContext): Promise<unknown>
}

function asObj(raw: unknown, label: string): Record<string, unknown> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error(`${label} must be an object`)
  }
  return raw as Record<string, unknown>
}

function resolveDefaultTarget(rawTarget: unknown, sessionId?: string): RuleTarget {
  if (rawTarget !== undefined) {
    return parseRuleTarget(rawTarget)
  }
  if (sessionId === undefined || sessionId.trim().length === 0) {
    throw new Error('target is required when no active calling session is present')
  }
  return { kind: 'session', sessionId }
}

/**
 * Builds the six canonical host-agnostic agent tools backed by `WakeupService`.
 * Host adapters (DSH, Pi, MCP/Antigravity) wrap these specs without duplicating validation logic.
 */
export function createWakeupToolSpecs(service: WakeupService): readonly CanonicalToolSpec[] {
  return [
    {
      name: 'wakeup_script_manage',
      label: 'Manage wakeup scripts',
      description:
        'Manage reusable wakeup trigger/context scripts. Scripts can live at any file path chosen by the agent, default to the plugin directory when path is omitted, or wrap a command.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['action'],
        properties: {
          action: {
            type: 'string',
            enum: ['save', 'list', 'read', 'delete'],
            description: 'Operation to perform on reusable script metadata and files.',
          },
          id: {
            type: 'string',
            description: 'Script identifier (optional on save; required on read/delete).',
          },
          name: { type: 'string', description: 'Human-readable script name (required on save).' },
          kind: {
            type: 'string',
            enum: ['trigger', 'context', 'combined'],
            description: 'Script role (defaults to combined on save).',
          },
          description: { type: 'string', description: 'What this script checks or extracts.' },
          content: {
            type: 'string',
            description:
              'File contents to write on save; omit to register an existing path or command.',
          },
          path: {
            type: 'string',
            description:
              'Custom file path (absolute or relative). Omit to save into the default scripts directory.',
          },
          extension: {
            type: 'string',
            description: 'File extension when saving into the default directory (default: .mjs).',
          },
          runtime: {
            type: 'string',
            description: 'Optional explicit runtime executable (e.g. python3, bash, bun).',
          },
          cwd: {
            type: 'string',
            description: 'Optional working directory when executing this script.',
          },
          command: {
            type: 'array',
            items: { type: 'string' },
            description: 'Direct command argv array instead of a script file path.',
          },
          tags: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional discovery tags.',
          },
          paramsHint: {
            type: 'string',
            description: 'Short note describing expected params JSON.',
          },
        },
      },
      concurrencySafe: false,
      async execute(rawArgs) {
        const args = asObj(rawArgs, 'args')
        const action = String(args.action)
        if (action === 'list') {
          return { scripts: service.listScripts() }
        }
        if (action === 'read') {
          if (typeof args.id !== 'string') throw new Error('id is required for action=read')
          return service.readScriptContent(args.id)
        }
        if (action === 'delete') {
          if (typeof args.id !== 'string') throw new Error('id is required for action=delete')
          return { id: args.id, deleted: await service.deleteScript(args.id) }
        }
        if (action === 'save') {
          if (typeof args.name !== 'string' || args.name.trim().length === 0) {
            throw new Error('name is required for action=save')
          }
          const kind = (args.kind ?? 'combined') as ScriptKind
          const script = await service.saveScript({
            name: args.name,
            kind,
            ...(typeof args.id === 'string' ? { id: args.id } : {}),
            ...(typeof args.description === 'string' ? { description: args.description } : {}),
            ...(typeof args.content === 'string' ? { content: args.content } : {}),
            ...(typeof args.path === 'string' ? { path: args.path } : {}),
            ...(typeof args.extension === 'string' ? { extension: args.extension } : {}),
            ...(typeof args.runtime === 'string' ? { runtime: args.runtime } : {}),
            ...(typeof args.cwd === 'string' ? { cwd: args.cwd } : {}),
            ...(Array.isArray(args.command) ? { command: args.command.map(String) } : {}),
            ...(Array.isArray(args.tags) ? { tags: args.tags.map(String) } : {}),
            ...(typeof args.paramsHint === 'string' ? { paramsHint: args.paramsHint } : {}),
          })
          return { script }
        }
        throw new Error(`Unsupported action "${action}"`)
      },
    },
    {
      name: 'wakeup_source_manage',
      label: 'Manage wakeup stream sources',
      description:
        'Manage persistent foreground CLI stream sources (e.g. qq-cli event watch --continuous, lark-cli event consume, fswatch). Stream output never wakes the agent directly; it only feeds subscribed wakeup rules.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['action'],
        properties: {
          action: {
            type: 'string',
            enum: ['put', 'list', 'get', 'start', 'stop', 'delete'],
            description: 'Operation on managed stream sources.',
          },
          id: { type: 'string', description: 'Stream source identifier.' },
          name: { type: 'string', description: 'Human-readable name (required on put).' },
          description: {
            type: 'string',
            description: 'Description of this external context stream.',
          },
          command: {
            type: 'array',
            items: { type: 'string' },
            description: 'Foreground CLI command argv (required on put).',
          },
          cwd: { type: 'string', description: 'Optional working directory.' },
          parseMode: {
            type: 'string',
            enum: ['ndjson', 'line'],
            description: 'How stdout lines are parsed into context events (default: ndjson).',
          },
          enabled: {
            type: 'boolean',
            description: 'Whether the stream should run immediately (default: true).',
          },
          restartEnabled: {
            type: 'boolean',
            description: 'Restart with backoff on unexpected exit (default: true).',
          },
        },
      },
      concurrencySafe: false,
      async execute(rawArgs) {
        const args = asObj(rawArgs, 'args')
        const action = String(args.action)
        if (action === 'list') {
          return { sources: service.listStreamSources() }
        }
        if (action === 'get') {
          if (typeof args.id !== 'string') throw new Error('id is required for action=get')
          const source = service.getStreamSource(args.id)
          return source === undefined ? { found: false, id: args.id } : { found: true, source }
        }
        if (action === 'start' || action === 'stop') {
          if (typeof args.id !== 'string') throw new Error(`id is required for action=${action}`)
          const source = await service.setStreamSourceEnabled(args.id, action === 'start')
          return { source }
        }
        if (action === 'delete') {
          if (typeof args.id !== 'string') throw new Error('id is required for action=delete')
          return { id: args.id, deleted: await service.deleteStreamSource(args.id) }
        }
        if (action === 'put') {
          if (
            typeof args.name !== 'string' ||
            !Array.isArray(args.command) ||
            args.command.length === 0
          ) {
            throw new Error('name and non-empty command are required for action=put')
          }
          const source = await service.putStreamSource({
            name: args.name,
            command: args.command.map(String),
            ...(typeof args.id === 'string' ? { id: args.id } : {}),
            ...(typeof args.description === 'string' ? { description: args.description } : {}),
            ...(typeof args.cwd === 'string' ? { cwd: args.cwd } : {}),
            ...(typeof args.parseMode === 'string'
              ? { parseMode: args.parseMode as StreamParseMode }
              : {}),
            ...(typeof args.enabled === 'boolean' ? { enabled: args.enabled } : {}),
            ...(typeof args.restartEnabled === 'boolean'
              ? { restartPolicy: { enabled: args.restartEnabled } }
              : {}),
          })
          return { source }
        }
        throw new Error(`Unsupported action "${action}"`)
      },
    },
    {
      name: 'wakeup_rule_put',
      label: 'Create or update wakeup rule',
      description:
        'Create or update a persistent wakeup rule binding a trigger script, optional reusable context scripts, drivers (interval, cron, once, turn_end, event), and target session (defaults to the current session).',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'trigger', 'drivers'],
        properties: {
          id: { type: 'string', description: 'Rule id (optional; derived from name if omitted).' },
          name: { type: 'string', description: 'Human-readable rule name.' },
          description: { type: 'string', description: 'What condition wakes the agent and why.' },
          target: {
            type: 'object',
            additionalProperties: true,
            description:
              'Optional target session ({ kind: "session", sessionId } or { kind: "new", cwd?, agentPreset? }). Defaults to the calling session.',
          },
          trigger: {
            type: 'object',
            additionalProperties: true,
            description:
              'Trigger binding: { ref: { kind: "id", id } | { kind: "path", path, runtime?, cwd? } | { kind: "command", command, cwd? }, params?: object }.',
          },
          contextProviders: {
            type: 'array',
            items: { type: 'object', additionalProperties: true },
            description: 'Optional lazy context scripts invoked only when injecting or waking.',
          },
          drivers: {
            type: 'array',
            items: { type: 'object', additionalProperties: true },
            description:
              'Evaluation triggers: interval ({ kind: "interval", intervalMs }), cron ({ kind: "cron", expression }), once ({ kind: "once", runAt }), turn_end ({ kind: "turn_end" }), event ({ kind: "event", source, batchWindowMs? }).',
          },
          state: {
            type: 'object',
            additionalProperties: true,
            description: 'Optional initial/replacement persistent JSON state passed to the script.',
          },
          limits: {
            type: 'object',
            additionalProperties: true,
            description:
              'Optional self-imposed limits: timeoutMs, cooldownMs, maxWakeupsPerHour, ttlAt, maxConsecutiveErrors.',
          },
          enabled: {
            type: 'boolean',
            description: 'Whether the rule starts active (default: true).',
          },
        },
      },
      concurrencySafe: false,
      async execute(rawArgs, context) {
        const args = asObj(rawArgs, 'args')
        if (typeof args.name !== 'string' || args.name.trim().length === 0) {
          throw new Error('name is required')
        }
        const triggerObj = asObj(args.trigger, 'trigger')
        const triggerRef = parseScriptRef(triggerObj.ref, 'trigger.ref')
        const triggerParams =
          triggerObj.params === undefined ? undefined : asObj(triggerObj.params, 'trigger.params')

        if (!Array.isArray(args.drivers)) {
          throw new Error('drivers must be an array')
        }
        const drivers: RuleDriver[] = args.drivers.map((d, i) =>
          parseRuleDriver(d, `drivers[${i}]`),
        )

        const contextProviders: ContextProviderBinding[] | undefined =
          args.contextProviders === undefined
            ? undefined
            : Array.isArray(args.contextProviders)
              ? args.contextProviders.map((item, i) => {
                  const obj = asObj(item, `contextProviders[${i}]`)
                  const ref = parseScriptRef(obj.ref, `contextProviders[${i}].ref`)
                  return {
                    ref,
                    ...(typeof obj.title === 'string' ? { title: obj.title } : {}),
                    ...(obj.params !== undefined
                      ? { params: asObj(obj.params, `contextProviders[${i}].params`) }
                      : {}),
                  }
                })
              : (() => {
                  throw new Error('contextProviders must be an array')
                })()

        const target = resolveDefaultTarget(args.target, context.sessionId)
        const state = args.state === undefined ? undefined : asObj(args.state, 'state')
        const limits =
          args.limits === undefined ? undefined : (asObj(args.limits, 'limits') as RuleLimits)

        const rule = await service.putRule({
          name: args.name,
          target,
          trigger: {
            ref: triggerRef,
            ...(triggerParams === undefined ? {} : { params: triggerParams }),
          },
          drivers,
          ...(typeof args.id === 'string' ? { id: args.id } : {}),
          ...(typeof args.description === 'string' ? { description: args.description } : {}),
          ...(contextProviders === undefined ? {} : { contextProviders }),
          ...(state === undefined ? {} : { state }),
          ...(limits === undefined ? {} : { limits }),
          ...(typeof args.enabled === 'boolean' ? { enabled: args.enabled } : {}),
        })
        return { rule }
      },
    },
    {
      name: 'wakeup_rule_list',
      label: 'List wakeup rules',
      description:
        'List all persistent wakeup rules or inspect one rule by id, including its persisted state, staged context count, and latest evaluation summary.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', description: 'Optional rule id to view a single rule in full.' },
        },
      },
      concurrencySafe: true,
      async execute(rawArgs) {
        const args = asObj(rawArgs, 'args')
        if (typeof args.id === 'string') {
          const rule = service.getRule(args.id)
          return rule === undefined ? { found: false, id: args.id } : { found: true, rule }
        }
        return { rules: service.listRules() }
      },
    },
    {
      name: 'wakeup_rule_control',
      label: 'Control wakeup rule',
      description: 'Pause, resume, delete, or manually run an existing wakeup rule.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'action'],
        properties: {
          id: { type: 'string', description: 'Rule id.' },
          action: {
            type: 'string',
            enum: ['pause', 'resume', 'delete', 'run_now'],
            description: 'Lifecycle action to apply to the rule.',
          },
        },
      },
      concurrencySafe: false,
      async execute(rawArgs) {
        const args = asObj(rawArgs, 'args')
        const id = String(args.id)
        const action = String(args.action)
        if (action === 'pause') return { rule: await service.pauseRule(id) }
        if (action === 'resume') return { rule: await service.resumeRule(id) }
        if (action === 'delete') return { id, deleted: await service.deleteRule(id) }
        if (action === 'run_now') return { id, evaluation: await service.runRuleNow(id) }
        throw new Error(`Unsupported action "${action}"`)
      },
    },
    {
      name: 'wakeup_rule_test',
      label: 'Dry-run wakeup rule',
      description:
        'Dry-run a wakeup rule and its lazy context scripts against live data or sample incomingEvents without mutating persisted state or waking any session.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['id'],
        properties: {
          id: { type: 'string', description: 'Rule id to test.' },
          incomingEvents: {
            type: 'array',
            items: { type: 'object', additionalProperties: true },
            description: 'Optional simulated ContextEvent objects to feed into the script.',
          },
          overrideParams: {
            type: 'object',
            additionalProperties: true,
            description: 'Optional temporary params override for this dry run.',
          },
          overrideState: {
            type: 'object',
            additionalProperties: true,
            description: 'Optional temporary state override for this dry run.',
          },
        },
      },
      concurrencySafe: true,
      async execute(rawArgs, context) {
        const args = asObj(rawArgs, 'args')
        if (typeof args.id !== 'string') throw new Error('id is required')
        const incomingEvents: ContextEventInput[] | undefined = Array.isArray(args.incomingEvents)
          ? args.incomingEvents.map((ev, i) => {
              const obj = asObj(ev, `incomingEvents[${i}]`)
              return {
                source: typeof obj.source === 'string' ? obj.source : 'dry-run',
                payload: obj.payload ?? obj,
                ...(typeof obj.type === 'string' ? { type: obj.type } : {}),
                ...(typeof obj.dedupeKey === 'string' ? { dedupeKey: obj.dedupeKey } : {}),
                ...(typeof obj.occurredAt === 'string' ? { occurredAt: obj.occurredAt } : {}),
              }
            })
          : undefined
        return service.testRule(args.id, {
          ...(context.signal === undefined ? {} : { signal: context.signal }),
          ...(incomingEvents === undefined ? {} : { incomingEvents }),
          ...(args.overrideParams !== undefined
            ? { overrideParams: asObj(args.overrideParams, 'overrideParams') }
            : {}),
          ...(args.overrideState !== undefined
            ? { overrideState: asObj(args.overrideState, 'overrideState') }
            : {}),
        })
      },
    },
  ]
}
