import {
  asArgvArray,
  asEnumValue,
  asNonEmptyString,
  asOptionalNonNegativeNumber,
  asOptionalPositiveNumber,
  asOptionalString,
  asRecord,
  asStringArray,
  asStringRecord,
} from './parse-utils.js'
import { parseCronExpression } from './schedule.js'
import type {
  BuiltinTriggerId,
  ContextProviderBinding,
  RuleDriver,
  RuleEvaluationSummary,
  RuleLimits,
  RuleRecord,
  RuleStatus,
  RuleTarget,
  ScriptKind,
  ScriptRecord,
  ScriptRef,
  ScriptSource,
  StagedContextRecord,
  StreamParseMode,
  StreamRestartPolicy,
  StreamSourceRecord,
  TriggerKind,
  WakeupAction,
} from './types.js'

const BUILTIN_TRIGGER_IDS: readonly BuiltinTriggerId[] = ['delegation_notify']
const SCRIPT_KINDS: readonly ScriptKind[] = ['trigger', 'context', 'combined']
const STREAM_PARSE_MODES: readonly StreamParseMode[] = ['ndjson', 'line']
const RULE_STATUSES: readonly RuleStatus[] = ['active', 'paused', 'completed']
const TRIGGER_KINDS: readonly TriggerKind[] = ['timer', 'turn_end', 'event', 'manual', 'dry_run']
const WAKEUP_ACTIONS: readonly WakeupAction[] = ['noop', 'stage', 'inject', 'followup', 'steer']

export function parseScriptSource(value: unknown, label = 'source'): ScriptSource {
  const obj = asRecord(value, label)
  if (obj.kind === 'path') {
    const path = asNonEmptyString(obj.path, `${label}.path`)
    const runtime = asOptionalString(obj.runtime, `${label}.runtime`)
    const cwd = asOptionalString(obj.cwd, `${label}.cwd`)
    return {
      kind: 'path',
      path,
      ...(runtime === undefined ? {} : { runtime }),
      ...(cwd === undefined ? {} : { cwd }),
    }
  }
  if (obj.kind === 'command') {
    const command = asArgvArray(obj.command, `${label}.command`)
    const cwd = asOptionalString(obj.cwd, `${label}.cwd`)
    return {
      kind: 'command',
      command,
      ...(cwd === undefined ? {} : { cwd }),
    }
  }
  throw new Error(`${label}.kind must be 'path' or 'command'`)
}

export function parseScriptRef(value: unknown, label = 'ref'): ScriptRef {
  const obj = asRecord(value, label)
  if (obj.kind === 'id') {
    return { kind: 'id', id: asNonEmptyString(obj.id, `${label}.id`) }
  }
  if (obj.kind === 'builtin') {
    return {
      kind: 'builtin',
      builtin: asEnumValue(obj.builtin, BUILTIN_TRIGGER_IDS, `${label}.builtin`),
    }
  }
  return parseScriptSource(obj, label)
}

export function parseScriptRecord(value: unknown): ScriptRecord {
  const obj = asRecord(value, 'ScriptRecord')
  const id = asNonEmptyString(obj.id, 'ScriptRecord.id')
  const name = asNonEmptyString(obj.name, 'ScriptRecord.name')
  const kind = asEnumValue(obj.kind, SCRIPT_KINDS, 'ScriptRecord.kind')
  const description = asOptionalString(obj.description, 'ScriptRecord.description')
  const paramsHint = asOptionalString(obj.paramsHint, 'ScriptRecord.paramsHint')
  const tags = obj.tags === undefined ? undefined : asStringArray(obj.tags, 'ScriptRecord.tags')
  const source = parseScriptSource(obj.source, 'ScriptRecord.source')
  const createdAt = asNonEmptyString(obj.createdAt, 'ScriptRecord.createdAt')
  const updatedAt = asNonEmptyString(obj.updatedAt, 'ScriptRecord.updatedAt')
  return {
    id,
    name,
    kind,
    source,
    createdAt,
    updatedAt,
    ...(description === undefined ? {} : { description }),
    ...(tags === undefined ? {} : { tags }),
    ...(paramsHint === undefined ? {} : { paramsHint }),
  }
}

function parseRestartPolicy(value: unknown): StreamRestartPolicy {
  const obj = asRecord(value, 'restartPolicy')
  if (typeof obj.enabled !== 'boolean') throw new Error('restartPolicy.enabled must be boolean')
  const initialDelayMs = asOptionalPositiveNumber(
    obj.initialDelayMs,
    'restartPolicy.initialDelayMs',
  )
  const maxDelayMs = asOptionalPositiveNumber(obj.maxDelayMs, 'restartPolicy.maxDelayMs')
  return {
    enabled: obj.enabled,
    ...(initialDelayMs === undefined ? {} : { initialDelayMs }),
    ...(maxDelayMs === undefined ? {} : { maxDelayMs }),
  }
}

export function parseStreamSourceRecord(value: unknown): StreamSourceRecord {
  const obj = asRecord(value, 'StreamSourceRecord')
  const id = asNonEmptyString(obj.id, 'StreamSourceRecord.id')
  const name = asNonEmptyString(obj.name, 'StreamSourceRecord.name')
  const description = asOptionalString(obj.description, 'StreamSourceRecord.description')
  const command = asArgvArray(obj.command, 'StreamSourceRecord.command')
  const cwd = asOptionalString(obj.cwd, 'StreamSourceRecord.cwd')
  const env = obj.env === undefined ? undefined : asStringRecord(obj.env, 'StreamSourceRecord.env')
  const parseMode = asEnumValue(
    obj.parseMode ?? 'ndjson',
    STREAM_PARSE_MODES,
    'StreamSourceRecord.parseMode',
  )
  if (typeof obj.enabled !== 'boolean') {
    throw new Error('StreamSourceRecord.enabled must be boolean')
  }
  const restartPolicy =
    obj.restartPolicy === undefined ? undefined : parseRestartPolicy(obj.restartPolicy)
  const createdAt = asNonEmptyString(obj.createdAt, 'StreamSourceRecord.createdAt')
  const updatedAt = asNonEmptyString(obj.updatedAt, 'StreamSourceRecord.updatedAt')
  return {
    id,
    name,
    command,
    parseMode,
    enabled: obj.enabled,
    createdAt,
    updatedAt,
    ...(description === undefined ? {} : { description }),
    ...(cwd === undefined ? {} : { cwd }),
    ...(env === undefined ? {} : { env }),
    ...(restartPolicy === undefined ? {} : { restartPolicy }),
  }
}

export function parseRuleTarget(value: unknown): RuleTarget {
  const obj = asRecord(value, 'target')
  if (obj.kind === 'session') {
    return { kind: 'session', sessionId: asNonEmptyString(obj.sessionId, 'target.sessionId') }
  }
  if (obj.kind === 'new') {
    const cwd = asOptionalString(obj.cwd, 'target.cwd')
    const agentPreset = asOptionalString(obj.agentPreset, 'target.agentPreset')
    return {
      kind: 'new',
      ...(cwd === undefined ? {} : { cwd }),
      ...(agentPreset === undefined ? {} : { agentPreset }),
    }
  }
  if (obj.kind === 'delegation') {
    return {
      kind: 'delegation',
      delegationId: asNonEmptyString(obj.delegationId, 'target.delegationId'),
    }
  }
  throw new Error("target.kind must be 'session', 'new', or 'delegation'")
}

export function parseRuleDriver(value: unknown, label = 'driver'): RuleDriver {
  const obj = asRecord(value, label)
  switch (obj.kind) {
    case 'interval': {
      const intervalMs = asOptionalPositiveNumber(obj.intervalMs, `${label}.intervalMs`)
      if (intervalMs === undefined) throw new Error(`${label}.intervalMs is required`)
      return { kind: 'interval', intervalMs }
    }
    case 'cron': {
      const expression = asNonEmptyString(obj.expression, `${label}.expression`)
      parseCronExpression(expression)
      return { kind: 'cron', expression }
    }
    case 'once': {
      const runAt = asNonEmptyString(obj.runAt, `${label}.runAt`)
      if (!Number.isFinite(Date.parse(runAt))) {
        throw new Error(`${label}.runAt must be a valid ISO timestamp`)
      }
      return { kind: 'once', runAt }
    }
    case 'turn_end':
      return { kind: 'turn_end' }
    case 'event': {
      const source = asNonEmptyString(obj.source, `${label}.source`)
      const batchWindowMs = asOptionalNonNegativeNumber(obj.batchWindowMs, `${label}.batchWindowMs`)
      return {
        kind: 'event',
        source,
        ...(batchWindowMs === undefined ? {} : { batchWindowMs }),
      }
    }
    default:
      throw new Error(`${label}.kind is unsupported`)
  }
}

export function parseRuleLimits(value: unknown): RuleLimits {
  const obj = asRecord(value, 'limits')
  const timeoutMs = asOptionalPositiveNumber(obj.timeoutMs, 'limits.timeoutMs')
  const cooldownMs = asOptionalNonNegativeNumber(obj.cooldownMs, 'limits.cooldownMs')
  const maxWakeupsPerHour = asOptionalPositiveNumber(
    obj.maxWakeupsPerHour,
    'limits.maxWakeupsPerHour',
  )
  const ttlAt = asOptionalString(obj.ttlAt, 'limits.ttlAt')
  if (ttlAt !== undefined && !Number.isFinite(Date.parse(ttlAt))) {
    throw new Error('limits.ttlAt must be a valid ISO timestamp')
  }
  const maxConsecutiveErrors = asOptionalPositiveNumber(
    obj.maxConsecutiveErrors,
    'limits.maxConsecutiveErrors',
  )
  return {
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(cooldownMs === undefined ? {} : { cooldownMs }),
    ...(maxWakeupsPerHour === undefined ? {} : { maxWakeupsPerHour }),
    ...(ttlAt === undefined ? {} : { ttlAt }),
    ...(maxConsecutiveErrors === undefined ? {} : { maxConsecutiveErrors }),
  }
}

export function parseContextProviderBinding(
  value: unknown,
  label = 'contextProvider',
): ContextProviderBinding {
  const obj = asRecord(value, label)
  const ref = parseScriptRef(obj.ref, `${label}.ref`)
  const title = asOptionalString(obj.title, `${label}.title`)
  const params = obj.params === undefined ? undefined : asRecord(obj.params, `${label}.params`)
  return {
    ref,
    ...(title === undefined ? {} : { title }),
    ...(params === undefined ? {} : { params }),
  }
}

function parseEvaluationSummary(value: unknown): RuleEvaluationSummary {
  const obj = asRecord(value, 'lastEvaluation')
  const evaluatedAt = asNonEmptyString(obj.evaluatedAt, 'lastEvaluation.evaluatedAt')
  const triggerKind = asEnumValue(obj.triggerKind, TRIGGER_KINDS, 'lastEvaluation.triggerKind')
  if (typeof obj.ok !== 'boolean') throw new Error('lastEvaluation.ok must be boolean')
  if (typeof obj.wokeUp !== 'boolean') throw new Error('lastEvaluation.wokeUp must be boolean')
  if (typeof obj.durationMs !== 'number' || !Number.isFinite(obj.durationMs)) {
    throw new Error('lastEvaluation.durationMs must be a finite number')
  }
  const action =
    obj.action === undefined
      ? undefined
      : asEnumValue(obj.action, WAKEUP_ACTIONS, 'lastEvaluation.action')
  const suppressedReason = asOptionalString(obj.suppressedReason, 'lastEvaluation.suppressedReason')
  const error = asOptionalString(obj.error, 'lastEvaluation.error')
  const stderrPreview = asOptionalString(obj.stderrPreview, 'lastEvaluation.stderrPreview')
  return {
    evaluatedAt,
    triggerKind,
    ok: obj.ok,
    wokeUp: obj.wokeUp,
    durationMs: obj.durationMs,
    ...(action === undefined ? {} : { action }),
    ...(suppressedReason === undefined ? {} : { suppressedReason }),
    ...(error === undefined ? {} : { error }),
    ...(stderrPreview === undefined ? {} : { stderrPreview }),
  }
}

export function parseRuleRecord(value: unknown): RuleRecord {
  const obj = asRecord(value, 'RuleRecord')
  const id = asNonEmptyString(obj.id, 'RuleRecord.id')
  const name = asNonEmptyString(obj.name, 'RuleRecord.name')
  const description = asOptionalString(obj.description, 'RuleRecord.description')
  const status = asEnumValue(obj.status, RULE_STATUSES, 'RuleRecord.status')
  const target = parseRuleTarget(obj.target)
  const triggerObj = asRecord(obj.trigger, 'RuleRecord.trigger')
  const triggerRef = parseScriptRef(triggerObj.ref, 'RuleRecord.trigger.ref')
  const triggerParams =
    triggerObj.params === undefined
      ? undefined
      : asRecord(triggerObj.params, 'RuleRecord.trigger.params')
  const contextProviders =
    obj.contextProviders === undefined
      ? undefined
      : Array.isArray(obj.contextProviders)
        ? obj.contextProviders.map((item, i) =>
            parseContextProviderBinding(item, `RuleRecord.contextProviders[${i}]`),
          )
        : (() => {
            throw new Error('RuleRecord.contextProviders must be an array')
          })()
  if (!Array.isArray(obj.drivers)) {
    throw new Error('RuleRecord.drivers must be an array')
  }
  const drivers = obj.drivers.map((item, i) => parseRuleDriver(item, `RuleRecord.drivers[${i}]`))
  const state = obj.state === undefined ? {} : asRecord(obj.state, 'RuleRecord.state')
  const nextRunAt = asOptionalString(obj.nextRunAt, 'RuleRecord.nextRunAt')
  const limits = obj.limits === undefined ? undefined : parseRuleLimits(obj.limits)
  const wakeupTimestamps =
    obj.wakeupTimestamps === undefined
      ? []
      : asStringArray(obj.wakeupTimestamps, 'RuleRecord.wakeupTimestamps')
  const consecutiveErrors =
    obj.consecutiveErrors === undefined
      ? 0
      : (asOptionalNonNegativeNumber(obj.consecutiveErrors, 'RuleRecord.consecutiveErrors') ?? 0)
  const lastEvaluation =
    obj.lastEvaluation === undefined ? undefined : parseEvaluationSummary(obj.lastEvaluation)
  const createdAt = asNonEmptyString(obj.createdAt, 'RuleRecord.createdAt')
  const updatedAt = asNonEmptyString(obj.updatedAt, 'RuleRecord.updatedAt')

  return {
    id,
    name,
    status,
    target,
    trigger: {
      ref: triggerRef,
      ...(triggerParams === undefined ? {} : { params: triggerParams }),
    },
    drivers,
    state,
    wakeupTimestamps,
    consecutiveErrors,
    createdAt,
    updatedAt,
    ...(description === undefined ? {} : { description }),
    ...(contextProviders === undefined ? {} : { contextProviders }),
    ...(nextRunAt === undefined ? {} : { nextRunAt }),
    ...(limits === undefined ? {} : { limits }),
    ...(lastEvaluation === undefined ? {} : { lastEvaluation }),
  }
}

export function parseStagedContextRecord(value: unknown): StagedContextRecord {
  const obj = asRecord(value, 'StagedContextRecord')
  const id = asNonEmptyString(obj.id, 'StagedContextRecord.id')
  const scopeKey = asNonEmptyString(obj.scopeKey, 'StagedContextRecord.scopeKey')
  const ruleId = asNonEmptyString(obj.ruleId, 'StagedContextRecord.ruleId')
  const ruleName = asNonEmptyString(obj.ruleName, 'StagedContextRecord.ruleName')
  const title = asOptionalString(obj.title, 'StagedContextRecord.title')
  const content = asOptionalString(obj.content, 'StagedContextRecord.content')
  if (content === undefined) throw new Error('StagedContextRecord.content must be a string')
  const createdAt = asNonEmptyString(obj.createdAt, 'StagedContextRecord.createdAt')
  return {
    id,
    scopeKey,
    ruleId,
    ruleName,
    content,
    createdAt,
    ...(title === undefined ? {} : { title }),
  }
}
