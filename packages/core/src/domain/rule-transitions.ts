import { shouldPauseOnError } from './guards.js'
import { computeNextRunAt } from './schedule.js'
import type {
  RuleEvaluationSummary,
  RuleRecord,
  TriggerKind,
  WakeupScriptDecision,
} from './types.js'

export interface SuccessRuleTransitionInput {
  readonly rule: RuleRecord
  readonly decision: WakeupScriptDecision
  readonly triggerKind: TriggerKind
  readonly nowMs: number
  readonly nowIso: string
  readonly durationMs: number
  readonly wokeUp: boolean
  readonly wakeupTimestamps: readonly string[]
  readonly suppressedReason?: string
  readonly stderrPreview?: string
}

export function buildSuccessRuleTransition(input: SuccessRuleTransitionInput): {
  readonly summary: RuleEvaluationSummary
  readonly updated: RuleRecord
} {
  const summary: RuleEvaluationSummary = {
    evaluatedAt: input.nowIso,
    triggerKind: input.triggerKind,
    ok: true,
    action: input.decision.action,
    wokeUp: input.wokeUp,
    durationMs: input.durationMs,
    ...(input.suppressedReason === undefined ? {} : { suppressedReason: input.suppressedReason }),
    ...(input.stderrPreview === undefined ? {} : { stderrPreview: input.stderrPreview }),
  }

  // Do not advance persisted state or deactivate when a waking decision was suppressed.
  const nextState =
    input.suppressedReason === undefined
      ? (input.decision.nextState ?? input.rule.state)
      : input.rule.state
  const nextStatus =
    input.decision.deactivate && input.suppressedReason === undefined
      ? 'completed'
      : input.rule.status
  const nextRunAt =
    nextStatus === 'active'
      ? computeNextRunAt(input.rule.drivers, input.nowMs, input.decision.nextRunAfterMs)
      : undefined

  const { nextRunAt: _oldNext, ...rest } = input.rule
  const updated: RuleRecord = {
    ...rest,
    status: nextStatus,
    state: nextState,
    wakeupTimestamps: [...input.wakeupTimestamps],
    consecutiveErrors: 0,
    lastEvaluation: summary,
    updatedAt: input.nowIso,
    ...(nextRunAt === undefined ? {} : { nextRunAt }),
  }

  return { summary, updated }
}

export interface FailureRuleTransitionInput {
  readonly rule: RuleRecord
  readonly triggerKind: TriggerKind
  readonly nowMs: number
  readonly error: string
  readonly durationMs: number
  readonly stderrPreview?: string
}

export function buildFailureRuleTransition(input: FailureRuleTransitionInput): {
  readonly summary: RuleEvaluationSummary
  readonly updated: RuleRecord
} {
  const nowIso = new Date(input.nowMs).toISOString()
  const nextErrors = input.rule.consecutiveErrors + 1
  const pause = shouldPauseOnError(input.rule, nextErrors)
  const summary: RuleEvaluationSummary = {
    evaluatedAt: nowIso,
    triggerKind: input.triggerKind,
    ok: false,
    wokeUp: false,
    error: input.error,
    durationMs: input.durationMs,
    ...(input.stderrPreview === undefined ? {} : { stderrPreview: input.stderrPreview }),
  }
  const nextStatus = pause ? 'paused' : input.rule.status
  const nextRunAt =
    nextStatus === 'active' ? computeNextRunAt(input.rule.drivers, input.nowMs) : undefined
  const { nextRunAt: _oldNext, ...rest } = input.rule
  const updated: RuleRecord = {
    ...rest,
    status: nextStatus,
    consecutiveErrors: nextErrors,
    lastEvaluation: summary,
    updatedAt: nowIso,
    ...(nextRunAt === undefined ? {} : { nextRunAt }),
  }

  return { summary, updated }
}
