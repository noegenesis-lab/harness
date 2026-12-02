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

export interface WakeupPluginConfig {
  readonly paused?: boolean
  readonly defaultTimeoutMs?: number
  readonly defaultScriptsDir?: string
  readonly maxStdoutBytes?: number
}

export const DEFAULT_TIMEOUT_MS = 30_000
export const DEFAULT_MAX_STDOUT_BYTES = 1_048_576
