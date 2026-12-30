export type JsonPrimitive = string | number | boolean | null
export type JsonValue = JsonPrimitive | JsonObject | JsonValue[]
export type JsonObject = { [key: string]: JsonValue }

export type ScriptKind = 'trigger' | 'context' | 'combined'

export type ScriptSource =
  | {
      readonly kind: 'path'
      readonly path: string
      readonly runtime?: string
      readonly cwd?: string
    }
  | {
      readonly kind: 'command'
      readonly command: readonly string[]
      readonly cwd?: string
    }

export interface ScriptRecord {
  readonly id: string
  readonly name: string
  readonly kind: ScriptKind
  readonly description?: string
  readonly source: ScriptSource
  readonly tags?: readonly string[]
  readonly paramsHint?: string
  readonly createdAt: string
  readonly updatedAt: string
}

export type BuiltinTriggerId = 'delegation_notify'

export type ScriptRef =
  | { readonly kind: 'id'; readonly id: string }
  | {
      readonly kind: 'path'
      readonly path: string
      readonly runtime?: string
      readonly cwd?: string
    }
  | {
      readonly kind: 'command'
      readonly command: readonly string[]
      readonly cwd?: string
    }
  | {
      readonly kind: 'builtin'
      readonly builtin: BuiltinTriggerId
    }

export type StreamParseMode = 'ndjson' | 'line'

export interface StreamRestartPolicy {
  readonly enabled: boolean
  readonly initialDelayMs?: number
  readonly maxDelayMs?: number
}

export interface StreamSourceRecord {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly command: readonly string[]
  readonly cwd?: string
  readonly env?: Readonly<Record<string, string>>
  readonly parseMode: StreamParseMode
  readonly enabled: boolean
  readonly restartPolicy?: StreamRestartPolicy
  readonly createdAt: string
  readonly updatedAt: string
}

export interface ContextEvent {
  readonly source: string
  readonly type?: string
  readonly payload: unknown
  readonly dedupeKey?: string
  readonly occurredAt: string
}

export interface ContextEventInput {
  readonly source: string
  readonly type?: string
  readonly payload: unknown
  readonly dedupeKey?: string
  readonly occurredAt?: string
}

export type RuleTarget =
  | { readonly kind: 'session'; readonly sessionId: string }
  | {
      readonly kind: 'new'
      readonly cwd?: string
      readonly agentPreset?: string
    }
  | { readonly kind: 'delegation'; readonly delegationId: string }

export type RuleDriver =
  | { readonly kind: 'interval'; readonly intervalMs: number }
  | { readonly kind: 'cron'; readonly expression: string }
  | { readonly kind: 'once'; readonly runAt: string }
  | { readonly kind: 'turn_end' }
  | {
      readonly kind: 'event'
      readonly source: string
      readonly batchWindowMs?: number
    }

export interface RuleLimits {
  readonly timeoutMs?: number
  readonly cooldownMs?: number
  readonly maxWakeupsPerHour?: number
  readonly ttlAt?: string
  readonly maxConsecutiveErrors?: number
}

export interface ContextProviderBinding {
  readonly ref: ScriptRef
  readonly title?: string
  readonly params?: Readonly<Record<string, unknown>>
}

export type RuleStatus = 'active' | 'paused' | 'completed'

export type TriggerKind = 'timer' | 'turn_end' | 'event' | 'manual' | 'dry_run'

export type WakeupAction = 'noop' | 'stage' | 'inject' | 'followup' | 'steer'

export interface ContextBlock {
  readonly title?: string
  readonly content: string
}

export interface DynamicContextInvocation {
  readonly script: string | ScriptRef
  readonly title?: string
  readonly params?: Readonly<Record<string, unknown>>
}

export interface WakeupScriptInput {
  readonly ruleId: string
  readonly ruleName: string
  readonly sessionId: string | null
  readonly now: string
  readonly triggerKind: TriggerKind
  readonly params: Readonly<Record<string, unknown>>
  readonly state: Readonly<Record<string, unknown>>
  readonly stagedContextCount: number
  readonly incomingEvents?: readonly ContextEvent[]
}

export interface WakeupScriptDecision {
  readonly action: WakeupAction
  readonly nextState?: Record<string, unknown>
  readonly context?: readonly ContextBlock[]
  readonly invokeContexts?: readonly DynamicContextInvocation[]
  readonly prompt?: string
  readonly flushStagedContext: boolean
  readonly nextRunAfterMs?: number
  readonly deactivate: boolean
}

export interface RuleEvaluationSummary {
  readonly evaluatedAt: string
  readonly triggerKind: TriggerKind
  readonly ok: boolean
  readonly action?: WakeupAction
  readonly wokeUp: boolean
  readonly suppressedReason?: string
  readonly error?: string
  readonly stderrPreview?: string
  readonly durationMs: number
}

export interface RuleRecord {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly status: RuleStatus
  readonly target: RuleTarget
  readonly trigger: {
    readonly ref: ScriptRef
    readonly params?: Readonly<Record<string, unknown>>
  }
  readonly contextProviders?: readonly ContextProviderBinding[]
  readonly drivers: readonly RuleDriver[]
  readonly state: Readonly<Record<string, unknown>>
  readonly nextRunAt?: string
  readonly limits?: RuleLimits
  readonly wakeupTimestamps: readonly string[]
  readonly consecutiveErrors: number
  readonly lastEvaluation?: RuleEvaluationSummary
  readonly createdAt: string
  readonly updatedAt: string
}

export interface StagedContextRecord {
  readonly id: string
  readonly scopeKey: string
  readonly ruleId: string
  readonly ruleName: string
  readonly title?: string
  readonly content: string
  readonly createdAt: string
}

export const DELEGATION_HARNESSES = ['pi', 'agy', 'dsh', 'codex', 'custom'] as const
export type DelegationHarness = (typeof DELEGATION_HARNESSES)[number]

export type DelegationStatus = 'starting' | 'running' | 'idle' | 'closed' | 'cancelled' | 'failed'

export type DelegationNotifyMode = 'on_turn' | 'on_group_settled' | 'manual'

export type DelegationSendMode = 'prompt' | 'steer' | 'followup'

export type CustomCliProtocol = 'jsonl' | 'oneshot'

export interface TurnMetrics {
  readonly durationMs?: number
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly cacheTokens?: number
  readonly costUsd?: number
  readonly toolCallCount?: number
  readonly model?: string
}

export interface DelegationTurnRecord {
  readonly turnIndex: number
  readonly sentAt: string
  readonly promptPreview: string
  readonly settledAt?: string
  readonly ok?: boolean
  readonly aborted?: boolean
  readonly outputPreview?: string
  readonly outputFilePath?: string
  readonly error?: string
  readonly metrics?: TurnMetrics
}

export interface DelegationGroupSummary {
  readonly total: number
  readonly starting: number
  readonly running: number
  readonly idle: number
  readonly closed: number
  readonly cancelled: number
  readonly failed: number
}

export interface DelegationEventPayload {
  readonly delegationId: string
  readonly parentSessionId?: string
  readonly rootRunId?: string
  readonly parentDelegationId?: string
  readonly callerHost?: string
  readonly groupId?: string
  readonly harness: DelegationHarness
  readonly name?: string
  readonly status: DelegationStatus
  readonly turnIndex?: number
  readonly ok?: boolean
  readonly aborted?: boolean
  readonly outputPreview?: string
  readonly outputFilePath?: string
  readonly error?: string
  readonly metrics?: TurnMetrics
  readonly groupSummary?: DelegationGroupSummary
}

export interface DelegationRecord {
  readonly id: string
  readonly groupId?: string
  readonly parentSessionId: string
  readonly rootRunId?: string
  readonly parentDelegationId?: string
  readonly callerHost?: string
  readonly harness: DelegationHarness
  readonly name?: string
  readonly cwd: string
  readonly model?: string
  readonly extraArgs?: readonly string[]
  readonly customCommand?: readonly string[]
  readonly customProtocol?: CustomCliProtocol
  readonly status: DelegationStatus
  readonly remoteSessionId?: string
  readonly depth: number
  readonly notifyMode: DelegationNotifyMode
  readonly notifyRuleId?: string
  readonly turns: readonly DelegationTurnRecord[]
  readonly lastError?: string
  readonly createdAt: string
  readonly updatedAt: string
}

export interface DelegationSummary {
  readonly id: string
  readonly name?: string
  readonly groupId?: string
  readonly rootRunId?: string
  readonly parentDelegationId?: string
  readonly callerHost?: string
  readonly harness: DelegationHarness
  readonly status: DelegationStatus
  readonly depth?: number
  readonly turnCount: number
  readonly lastTurnOk?: boolean
  readonly updatedAt: string
  readonly lastError?: string
}

export interface DelegationReceipt {
  readonly id: string
  readonly status: DelegationStatus
  readonly harness: DelegationHarness
  readonly turnCount: number
  readonly updatedAt: string
  readonly name?: string
  readonly groupId?: string
  readonly lastError?: string
}

export interface WakeupPluginConfig {
  readonly paused?: boolean
  readonly defaultTimeoutMs?: number
  readonly defaultScriptsDir?: string
  readonly maxStdoutBytes?: number
  /** Maximum deferred incoming events buffered per rule while awaiting turn end (default: 256). */
  readonly maxDeferredEvents?: number
}

export const DEFAULT_TIMEOUT_MS = 30_000
export const DEFAULT_MAX_STDOUT_BYTES = 1_048_576
export const DEFAULT_DELEGATION_PREVIEW_CHARS = 4_096
export const DEFAULT_DELEGATION_NOTIFY_PREVIEW_CHARS = 600
export const DEFAULT_READ_OUTPUT_MAX_CHARS = 16_384
