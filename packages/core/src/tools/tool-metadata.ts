import {
  type CustomCliProtocol,
  DELEGATION_HARNESSES,
  type DelegationNotifyMode,
  type DelegationSendMode,
  type DelegationStatus,
  type RuleStatus,
  type ScriptKind,
  type StreamParseMode,
} from '../domain/types.js'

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
  readonly callerDelegationId?: string
  readonly callerHost?: string
  readonly signal?: AbortSignal
}

export interface ToolMetadata {
  readonly name: string
  readonly label: string
  readonly description: string
  readonly parameters: ToolJsonSchemaNode & { readonly type: 'object' }
  readonly concurrencySafe: boolean
}

export interface CanonicalToolSpec extends ToolMetadata {
  execute(rawArgs: unknown, context: ToolExecutionContext): Promise<unknown>
}

export const SCRIPT_KIND_VALUES: readonly ScriptKind[] = ['trigger', 'context', 'combined']
export const STREAM_PARSE_MODE_VALUES: readonly StreamParseMode[] = ['ndjson', 'line']
export const RULE_STATUS_VALUES: readonly RuleStatus[] = ['active', 'paused', 'completed']
export const DELEGATION_NOTIFY_VALUES: readonly DelegationNotifyMode[] = [
  'on_turn',
  'on_group_settled',
  'manual',
]
export const DELEGATION_SEND_MODE_VALUES: readonly DelegationSendMode[] = [
  'prompt',
  'steer',
  'followup',
]
export const CUSTOM_CLI_PROTOCOL_VALUES: readonly CustomCliProtocol[] = ['jsonl', 'oneshot']
export const DELEGATION_STATUS_VALUES: readonly DelegationStatus[] = [
  'starting',
  'running',
  'idle',
  'closed',
  'cancelled',
  'failed',
]
export const DELEGATION_WAIT_FOR_VALUES = ['any', 'all'] as const

export const wakeupToolMetadata: readonly ToolMetadata[] = [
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
          enum: SCRIPT_KIND_VALUES,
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
          enum: STREAM_PARSE_MODE_VALUES,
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
  },
  {
    name: 'wakeup_rule_list',
    label: 'List wakeup rules',
    description:
      'List persistent wakeup rules (compact summaries excluding completed rules by default) or inspect one rule in full by id.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: 'Optional rule id to view a single rule in full.' },
        status: {
          type: 'string',
          enum: RULE_STATUS_VALUES,
          description: 'Optional rule status filter.',
        },
        includeCompleted: {
          type: 'boolean',
          description:
            'Include completed rules (such as historical delegate-notify-* rules) when status is omitted (default: false).',
        },
        limit: {
          type: 'integer',
          description: 'Maximum number of rules to return.',
        },
        full: {
          type: 'boolean',
          description:
            'Return full rule records including state and trigger definitions instead of compact summaries (default: false).',
        },
      },
    },
    concurrencySafe: true,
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
  },
]

export const delegationToolMetadata: readonly ToolMetadata[] = [
  {
    name: 'delegate_spawn',
    label: 'Spawn delegated subagent',
    description:
      'Spawn a persistent, multi-turn subagent on the specified harness (pi, agy, dsh, codex, or custom CLI) and submit its initial prompt asynchronously. Returns immediately without blocking; child turn settlements arrive via ContextEvents and wakeup rules.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['harness', 'prompt'],
      properties: {
        harness: {
          type: 'string',
          enum: DELEGATION_HARNESSES,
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
          enum: CUSTOM_CLI_PROTOCOL_VALUES,
          description:
            'Protocol for harness="custom": "jsonl" (long-lived NDJSON stdin/stdout, default) or "oneshot" (per-turn invocation).',
        },
        notify: {
          type: 'string',
          enum: DELEGATION_NOTIFY_VALUES,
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
          enum: DELEGATION_SEND_MODE_VALUES,
          description:
            'Delivery mode: "prompt" (default when idle), "followup" (queue after current turn), or "steer" (intervene mid-run when supported).',
        },
      },
    },
    concurrencySafe: false,
  },
  {
    name: 'delegate_manage',
    label: 'Manage delegated subagents',
    description:
      'List summaries, inspect full records, read paginated turn outputs, wait for settlement, abort active turns, close/cancel single or grouped delegations, or prune terminal records and spilled disk outputs.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'get', 'read_output', 'abort', 'close', 'cancel', 'prune', 'wait'],
          description: 'Operation to perform on delegations.',
        },
        delegationId: {
          type: 'string',
          description:
            'Delegation identifier (required for get, read_output, abort; single-target selector for close, cancel, prune, wait).',
        },
        delegationIds: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Optional list of delegation identifiers for batch action="close", "cancel", or "prune".',
        },
        turnIndex: {
          type: 'integer',
          description: 'Optional 1-based turn index for action="read_output" (defaults to latest).',
        },
        groupId: {
          type: 'string',
          description:
            'Optional group identifier for action="list", batch "close"/"cancel", "prune", or "wait".',
        },
        rootRunId: {
          type: 'string',
          description:
            'Optional root run identifier for filtering action="list" or cascading action="cancel".',
        },
        cascade: {
          type: 'boolean',
          description:
            'When true on action="cancel", recursively cancel all descendant delegations in the subtree (default: false).',
        },
        status: {
          type: 'string',
          enum: DELEGATION_STATUS_VALUES,
          description: 'Optional status filter for action="list".',
        },
        includeClosed: {
          type: 'boolean',
          description:
            'Include closed and cancelled delegations in action="list" when status is omitted (default: false).',
        },
        allSessions: {
          type: 'boolean',
          description:
            'Include delegations from all parent sessions in action="list", batch "close"/"cancel", "prune", or "wait" (default: false, scoped to current session when available).',
        },
        limit: {
          type: 'integer',
          description: 'Optional maximum number of delegation summaries returned by action="list".',
        },
        offset: {
          type: 'integer',
          description: 'Optional 0-based character offset for action="read_output" (default: 0).',
        },
        maxChars: {
          type: 'integer',
          description:
            'Optional maximum characters returned by action="read_output" (default: 16384).',
        },
        tail: {
          type: 'boolean',
          description:
            'When true on action="read_output", return the last maxChars characters of the turn output.',
        },
        includeFailed: {
          type: 'boolean',
          description:
            'When true on action="prune", also prune failed delegations in addition to closed/cancelled ones (default: false).',
        },
        olderThanMs: {
          type: 'integer',
          description: 'Optional minimum age in milliseconds since updatedAt for action="prune".',
        },
        timeoutMs: {
          type: 'integer',
          description:
            'Optional bounded wait timeout in milliseconds for action="wait" (default: 10000, max: 30000).',
        },
        waitFor: {
          type: 'string',
          enum: DELEGATION_WAIT_FOR_VALUES,
          description: 'Settlement condition for group action="wait": "all" (default) or "any".',
        },
      },
    },
    concurrencySafe: false,
  },
]

export const harnessToolMetadata: readonly ToolMetadata[] = [
  ...wakeupToolMetadata,
  ...delegationToolMetadata,
]

export function bindToolHandlers(
  metadata: readonly ToolMetadata[],
  handlers: Readonly<
    Record<string, (rawArgs: unknown, context: ToolExecutionContext) => Promise<unknown>>
  >,
): readonly CanonicalToolSpec[] {
  return metadata.map((meta) => {
    const execute = handlers[meta.name]
    if (execute === undefined) {
      throw new Error(`Missing handler for tool "${meta.name}"`)
    }
    return { ...meta, execute }
  })
}
