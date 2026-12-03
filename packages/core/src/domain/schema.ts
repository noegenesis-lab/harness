import { parseCronExpression } from './schedule.js'
import type {
  BuiltinTriggerId,
  ContextProviderBinding,
  CustomCliProtocol,
  DelegationHarness,
  DelegationNotifyMode,
  DelegationRecord,
  DelegationStatus,
  DelegationTurnRecord,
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

export interface SchemaValidator<T> {
  parse(value: unknown): T
  safeParse(value: unknown): { success: true; data: T } | { success: false; error: Error }
}

function makeValidator<T>(fn: (value: unknown) => T): SchemaValidator<T> {
  return {
    parse: fn,
    safeParse(value: unknown) {
      try {
        return { success: true, data: fn(value) }
      } catch (error: unknown) {
        return {
          success: false,
          error: error instanceof Error ? error : new Error(String(error)),
        }
      }
    },
  }
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be an object`)
  }
  return value as Record<string, unknown>
}

function asNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string`)
  }
  return value
}

function asOptionalString(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new Error(`${label} must be a string`)
  return value
}

function asOptionalNonNegativeNumber(value: unknown, label: string): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new Error(`${label} must be a non-negative finite number`)
  }
  return value
}

function asOptionalPositiveNumber(value: unknown, label: string): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(`${label} must be a positive finite number`)
  }
  return value
}

function asStringArray(value: unknown, label: string, minLength = 0): string[] {
  if (!Array.isArray(value) || value.length < minLength) {
    throw new Error(`${label} must be an array of at least ${minLength} strings`)
  }
  const out: string[] = []
  for (let i = 0; i < value.length; i++) {
    out.push(asNonEmptyString(value[i], `${label}[${i}]`))
  }
  return out
}

function asAnyStringArray(value: unknown, label: string, minLength = 0): string[] {
  if (!Array.isArray(value) || value.length < minLength) {
    throw new Error(`${label} must be an array of at least ${minLength} strings`)
  }
  const out: string[] = []
  for (let i = 0; i < value.length; i++) {
    if (typeof value[i] !== 'string') {
      throw new Error(`${label}[${i}] must be a string`)
    }
    out.push(value[i] as string)
  }
  return out
}

function asStringRecord(value: unknown, label: string): Record<string, string> {
  const obj = asRecord(value, label)
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v !== 'string') throw new Error(`${label}.${k} must be a string`)
    out[k] = v
  }
  return out
}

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
    const command = asStringArray(obj.command, `${label}.command`, 1)
    const cwd = asOptionalString(obj.cwd, `${label}.cwd`)
    return {
      kind: 'command',
      command,
      ...(cwd === undefined ? {} : { cwd }),
    }
  }
  throw new Error(`${label}.kind must be 'path' or 'command'`)
}

const BUILTIN_TRIGGER_IDS = new Set<BuiltinTriggerId>(['delegation_notify'])

export function parseScriptRef(value: unknown, label = 'ref'): ScriptRef {
  const obj = asRecord(value, label)
  if (obj.kind === 'id') {
    return { kind: 'id', id: asNonEmptyString(obj.id, `${label}.id`) }
  }
  if (obj.kind === 'builtin') {
    if (
      typeof obj.builtin !== 'string' ||
      !BUILTIN_TRIGGER_IDS.has(obj.builtin as BuiltinTriggerId)
    ) {
      throw new Error(`${label}.builtin must be 'delegation_notify'`)
    }
    return { kind: 'builtin', builtin: obj.builtin as BuiltinTriggerId }
  }
  return parseScriptSource(obj, label)
}

const SCRIPT_KINDS = new Set<ScriptKind>(['trigger', 'context', 'combined'])

export function parseScriptRecord(value: unknown): ScriptRecord {
  const obj = asRecord(value, 'ScriptRecord')
  const id = asNonEmptyString(obj.id, 'ScriptRecord.id')
  const name = asNonEmptyString(obj.name, 'ScriptRecord.name')
  if (typeof obj.kind !== 'string' || !SCRIPT_KINDS.has(obj.kind as ScriptKind)) {
    throw new Error("ScriptRecord.kind must be 'trigger', 'context', or 'combined'")
  }
  const description = asOptionalString(obj.description, 'ScriptRecord.description')
  const paramsHint = asOptionalString(obj.paramsHint, 'ScriptRecord.paramsHint')
  const tags = obj.tags === undefined ? undefined : asStringArray(obj.tags, 'ScriptRecord.tags')
  const source = parseScriptSource(obj.source, 'ScriptRecord.source')
  const createdAt = asNonEmptyString(obj.createdAt, 'ScriptRecord.createdAt')
  const updatedAt = asNonEmptyString(obj.updatedAt, 'ScriptRecord.updatedAt')
  return {
    id,
    name,
    kind: obj.kind as ScriptKind,
    source,
    createdAt,
    updatedAt,
    ...(description === undefined ? {} : { description }),
    ...(tags === undefined ? {} : { tags }),
    ...(paramsHint === undefined ? {} : { paramsHint }),
  }
}

const STREAM_PARSE_MODES = new Set<StreamParseMode>(['ndjson', 'line'])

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
  const command = asStringArray(obj.command, 'StreamSourceRecord.command', 1)
  const cwd = asOptionalString(obj.cwd, 'StreamSourceRecord.cwd')
  const env = obj.env === undefined ? undefined : asStringRecord(obj.env, 'StreamSourceRecord.env')
  const parseMode = obj.parseMode ?? 'ndjson'
  if (typeof parseMode !== 'string' || !STREAM_PARSE_MODES.has(parseMode as StreamParseMode)) {
    throw new Error("StreamSourceRecord.parseMode must be 'ndjson' or 'line'")
  }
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
    parseMode: parseMode as StreamParseMode,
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
  throw new Error("target.kind must be 'session' or 'new'")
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

function parseContextProviderBinding(value: unknown, label: string): ContextProviderBinding {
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

const RULE_STATUSES = new Set<RuleStatus>(['active', 'paused', 'completed'])
const TRIGGER_KINDS = new Set<TriggerKind>(['timer', 'turn_end', 'event', 'manual', 'dry_run'])
const WAKEUP_ACTIONS = new Set<WakeupAction>(['noop', 'stage', 'inject', 'followup', 'steer'])

function parseEvaluationSummary(value: unknown): RuleEvaluationSummary {
  const obj = asRecord(value, 'lastEvaluation')
  const evaluatedAt = asNonEmptyString(obj.evaluatedAt, 'lastEvaluation.evaluatedAt')
  if (typeof obj.triggerKind !== 'string' || !TRIGGER_KINDS.has(obj.triggerKind as TriggerKind)) {
    throw new Error('lastEvaluation.triggerKind is invalid')
  }
  if (typeof obj.ok !== 'boolean') throw new Error('lastEvaluation.ok must be boolean')
  if (typeof obj.wokeUp !== 'boolean') throw new Error('lastEvaluation.wokeUp must be boolean')
  if (typeof obj.durationMs !== 'number' || !Number.isFinite(obj.durationMs)) {
    throw new Error('lastEvaluation.durationMs must be a finite number')
  }
  const action = obj.action
  if (
    action !== undefined &&
    (typeof action !== 'string' || !WAKEUP_ACTIONS.has(action as WakeupAction))
  ) {
    throw new Error('lastEvaluation.action is invalid')
  }
  const suppressedReason = asOptionalString(obj.suppressedReason, 'lastEvaluation.suppressedReason')
  const error = asOptionalString(obj.error, 'lastEvaluation.error')
  const stderrPreview = asOptionalString(obj.stderrPreview, 'lastEvaluation.stderrPreview')
  return {
    evaluatedAt,
    triggerKind: obj.triggerKind as TriggerKind,
    ok: obj.ok,
    wokeUp: obj.wokeUp,
    durationMs: obj.durationMs,
    ...(action === undefined ? {} : { action: action as WakeupAction }),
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
  if (typeof obj.status !== 'string' || !RULE_STATUSES.has(obj.status as RuleStatus)) {
    throw new Error("RuleRecord.status must be 'active', 'paused', or 'completed'")
  }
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
    status: obj.status as RuleStatus,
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

const DELEGATION_HARNESSES = new Set<DelegationHarness>(['pi', 'agy', 'dsh', 'custom'])
const DELEGATION_STATUSES = new Set<DelegationStatus>([
  'starting',
  'running',
  'idle',
  'closed',
  'cancelled',
  'failed',
])
const DELEGATION_NOTIFY_MODES = new Set<DelegationNotifyMode>([
  'on_turn',
  'on_group_settled',
  'manual',
])
const CUSTOM_CLI_PROTOCOLS = new Set<CustomCliProtocol>(['jsonl', 'oneshot'])

function parseDelegationTurnRecord(value: unknown, label: string): DelegationTurnRecord {
  const obj = asRecord(value, label)
  const turnIndex = asOptionalPositiveNumber(obj.turnIndex, `${label}.turnIndex`)
  if (turnIndex === undefined || !Number.isInteger(turnIndex)) {
    throw new Error(`${label}.turnIndex must be a positive integer`)
  }
  const sentAt = asNonEmptyString(obj.sentAt, `${label}.sentAt`)
  const promptPreview = asOptionalString(obj.promptPreview, `${label}.promptPreview`)
  if (promptPreview === undefined) {
    throw new Error(`${label}.promptPreview must be a string`)
  }
  const settledAt = asOptionalString(obj.settledAt, `${label}.settledAt`)
  if (obj.ok !== undefined && typeof obj.ok !== 'boolean') {
    throw new Error(`${label}.ok must be a boolean`)
  }
  if (obj.aborted !== undefined && typeof obj.aborted !== 'boolean') {
    throw new Error(`${label}.aborted must be a boolean`)
  }
  const outputPreview = asOptionalString(obj.outputPreview, `${label}.outputPreview`)
  const outputFilePath = asOptionalString(obj.outputFilePath, `${label}.outputFilePath`)
  const error = asOptionalString(obj.error, `${label}.error`)

  return {
    turnIndex,
    sentAt,
    promptPreview,
    ...(settledAt === undefined ? {} : { settledAt }),
    ...(obj.ok === undefined ? {} : { ok: obj.ok }),
    ...(obj.aborted === undefined ? {} : { aborted: obj.aborted }),
    ...(outputPreview === undefined ? {} : { outputPreview }),
    ...(outputFilePath === undefined ? {} : { outputFilePath }),
    ...(error === undefined ? {} : { error }),
  }
}

export function parseDelegationRecord(value: unknown): DelegationRecord {
  const obj = asRecord(value, 'DelegationRecord')
  const id = asNonEmptyString(obj.id, 'DelegationRecord.id')
  const groupId = asOptionalString(obj.groupId, 'DelegationRecord.groupId')
  const parentSessionId = asNonEmptyString(obj.parentSessionId, 'DelegationRecord.parentSessionId')
  if (
    typeof obj.harness !== 'string' ||
    !DELEGATION_HARNESSES.has(obj.harness as DelegationHarness)
  ) {
    throw new Error("DelegationRecord.harness must be 'pi', 'agy', 'dsh', or 'custom'")
  }
  const name = asOptionalString(obj.name, 'DelegationRecord.name')
  const cwd = asNonEmptyString(obj.cwd, 'DelegationRecord.cwd')
  const model = asOptionalString(obj.model, 'DelegationRecord.model')
  const extraArgs =
    obj.extraArgs === undefined
      ? undefined
      : asAnyStringArray(obj.extraArgs, 'DelegationRecord.extraArgs')
  const customCommand =
    obj.customCommand === undefined
      ? undefined
      : asAnyStringArray(obj.customCommand, 'DelegationRecord.customCommand', 1)
  if (customCommand !== undefined && customCommand[0]?.trim().length === 0) {
    throw new Error('DelegationRecord.customCommand[0] must be a non-empty string')
  }
  if (
    obj.customProtocol !== undefined &&
    (typeof obj.customProtocol !== 'string' ||
      !CUSTOM_CLI_PROTOCOLS.has(obj.customProtocol as CustomCliProtocol))
  ) {
    throw new Error("DelegationRecord.customProtocol must be 'jsonl' or 'oneshot'")
  }
  if (typeof obj.status !== 'string' || !DELEGATION_STATUSES.has(obj.status as DelegationStatus)) {
    throw new Error(
      "DelegationRecord.status must be 'starting', 'running', 'idle', 'closed', 'cancelled', or 'failed'",
    )
  }
  const remoteSessionId = asOptionalString(obj.remoteSessionId, 'DelegationRecord.remoteSessionId')
  const depth = asOptionalPositiveNumber(obj.depth, 'DelegationRecord.depth')
  if (depth === undefined || !Number.isInteger(depth)) {
    throw new Error('DelegationRecord.depth must be a positive integer')
  }
  if (
    typeof obj.notifyMode !== 'string' ||
    !DELEGATION_NOTIFY_MODES.has(obj.notifyMode as DelegationNotifyMode)
  ) {
    throw new Error(
      "DelegationRecord.notifyMode must be 'on_turn', 'on_group_settled', or 'manual'",
    )
  }
  const notifyRuleId = asOptionalString(obj.notifyRuleId, 'DelegationRecord.notifyRuleId')
  if (!Array.isArray(obj.turns)) {
    throw new Error('DelegationRecord.turns must be an array')
  }
  const turns = obj.turns.map((item, i) =>
    parseDelegationTurnRecord(item, `DelegationRecord.turns[${i}]`),
  )
  const lastError = asOptionalString(obj.lastError, 'DelegationRecord.lastError')
  const createdAt = asNonEmptyString(obj.createdAt, 'DelegationRecord.createdAt')
  const updatedAt = asNonEmptyString(obj.updatedAt, 'DelegationRecord.updatedAt')

  return {
    id,
    parentSessionId,
    harness: obj.harness as DelegationHarness,
    cwd,
    status: obj.status as DelegationStatus,
    depth,
    notifyMode: obj.notifyMode as DelegationNotifyMode,
    turns,
    createdAt,
    updatedAt,
    ...(groupId === undefined ? {} : { groupId }),
    ...(name === undefined ? {} : { name }),
    ...(model === undefined ? {} : { model }),
    ...(extraArgs === undefined ? {} : { extraArgs }),
    ...(customCommand === undefined ? {} : { customCommand }),
    ...(obj.customProtocol === undefined
      ? {}
      : { customProtocol: obj.customProtocol as CustomCliProtocol }),
    ...(remoteSessionId === undefined ? {} : { remoteSessionId }),
    ...(notifyRuleId === undefined ? {} : { notifyRuleId }),
    ...(lastError === undefined ? {} : { lastError }),
  }
}

export const scriptRecordValidator = makeValidator(parseScriptRecord)
export const streamSourceRecordValidator = makeValidator(parseStreamSourceRecord)
export const ruleRecordValidator = makeValidator(parseRuleRecord)
export const stagedContextRecordValidator = makeValidator(parseStagedContextRecord)
export const delegationRecordValidator = makeValidator(parseDelegationRecord)
