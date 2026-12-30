import {
  asAnyStringArray,
  asEnumValue,
  asNonEmptyString,
  asOptionalNonNegativeNumber,
  asOptionalPositiveNumber,
  asOptionalString,
  asRecord,
} from './parse-utils.js'
import {
  type CustomCliProtocol,
  DELEGATION_HARNESSES,
  type DelegationNotifyMode,
  type DelegationRecord,
  type DelegationStatus,
  type DelegationTurnRecord,
  type TurnMetrics,
} from './types.js'

const DELEGATION_STATUSES: readonly DelegationStatus[] = [
  'starting',
  'running',
  'idle',
  'closed',
  'cancelled',
  'failed',
]
const DELEGATION_NOTIFY_MODES: readonly DelegationNotifyMode[] = [
  'on_turn',
  'on_group_settled',
  'manual',
]
const CUSTOM_CLI_PROTOCOLS: readonly CustomCliProtocol[] = ['jsonl', 'oneshot']

function parseTurnMetrics(value: unknown, label: string): TurnMetrics {
  const obj = asRecord(value, label)
  const durationMs = asOptionalNonNegativeNumber(obj.durationMs, `${label}.durationMs`)
  const inputTokens = asOptionalNonNegativeNumber(obj.inputTokens, `${label}.inputTokens`)
  const outputTokens = asOptionalNonNegativeNumber(obj.outputTokens, `${label}.outputTokens`)
  const cacheTokens = asOptionalNonNegativeNumber(obj.cacheTokens, `${label}.cacheTokens`)
  const costUsd = asOptionalNonNegativeNumber(obj.costUsd, `${label}.costUsd`)
  const toolCallCount = asOptionalNonNegativeNumber(obj.toolCallCount, `${label}.toolCallCount`)
  const model = asOptionalString(obj.model, `${label}.model`)
  return {
    ...(durationMs === undefined ? {} : { durationMs }),
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(outputTokens === undefined ? {} : { outputTokens }),
    ...(cacheTokens === undefined ? {} : { cacheTokens }),
    ...(costUsd === undefined ? {} : { costUsd }),
    ...(toolCallCount === undefined ? {} : { toolCallCount }),
    ...(model === undefined || model.trim().length === 0 ? {} : { model }),
  }
}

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
  const metrics =
    obj.metrics === undefined ? undefined : parseTurnMetrics(obj.metrics, `${label}.metrics`)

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
    ...(metrics === undefined ? {} : { metrics }),
  }
}

export function parseDelegationRecord(value: unknown): DelegationRecord {
  const obj = asRecord(value, 'DelegationRecord')
  const id = asNonEmptyString(obj.id, 'DelegationRecord.id')
  const groupId = asOptionalString(obj.groupId, 'DelegationRecord.groupId')
  const parentSessionId = asNonEmptyString(obj.parentSessionId, 'DelegationRecord.parentSessionId')
  const rootRunId = asOptionalString(obj.rootRunId, 'DelegationRecord.rootRunId')
  const parentDelegationId = asOptionalString(
    obj.parentDelegationId,
    'DelegationRecord.parentDelegationId',
  )
  const callerHost = asOptionalString(obj.callerHost, 'DelegationRecord.callerHost')
  const harness = asEnumValue(obj.harness, DELEGATION_HARNESSES, 'DelegationRecord.harness')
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
  const customProtocol =
    obj.customProtocol === undefined
      ? undefined
      : asEnumValue(obj.customProtocol, CUSTOM_CLI_PROTOCOLS, 'DelegationRecord.customProtocol')
  const status = asEnumValue(obj.status, DELEGATION_STATUSES, 'DelegationRecord.status')
  const remoteSessionId = asOptionalString(obj.remoteSessionId, 'DelegationRecord.remoteSessionId')
  const depth = asOptionalPositiveNumber(obj.depth, 'DelegationRecord.depth')
  if (depth === undefined || !Number.isInteger(depth)) {
    throw new Error('DelegationRecord.depth must be a positive integer')
  }
  const notifyMode = asEnumValue(
    obj.notifyMode,
    DELEGATION_NOTIFY_MODES,
    'DelegationRecord.notifyMode',
  )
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
    harness,
    cwd,
    status,
    depth,
    notifyMode,
    turns,
    createdAt,
    updatedAt,
    ...(groupId === undefined ? {} : { groupId }),
    ...(rootRunId === undefined || rootRunId.trim().length === 0 ? {} : { rootRunId }),
    ...(parentDelegationId === undefined || parentDelegationId.trim().length === 0
      ? {}
      : { parentDelegationId }),
    ...(callerHost === undefined || callerHost.trim().length === 0 ? {} : { callerHost }),
    ...(name === undefined ? {} : { name }),
    ...(model === undefined ? {} : { model }),
    ...(extraArgs === undefined ? {} : { extraArgs }),
    ...(customCommand === undefined ? {} : { customCommand }),
    ...(customProtocol === undefined ? {} : { customProtocol }),
    ...(remoteSessionId === undefined ? {} : { remoteSessionId }),
    ...(notifyRuleId === undefined ? {} : { notifyRuleId }),
    ...(lastError === undefined ? {} : { lastError }),
  }
}
