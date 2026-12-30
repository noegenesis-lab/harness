import {
  asAnyStringArray,
  asEnumValue,
  asNonEmptyString,
  asOptionalString,
  asRecord,
  asStringArray,
} from '../domain/parse-utils.js'
import {
  DELEGATION_HARNESSES,
  type DelegationReceipt,
  type DelegationRecord,
  type DelegationSummary,
} from '../domain/types.js'
import type { DelegationService } from '../services/delegation-service.js'
import type { WakeupService } from '../services/wakeup-service.js'
import {
  bindToolHandlers,
  type CanonicalToolSpec,
  CUSTOM_CLI_PROTOCOL_VALUES,
  DELEGATION_NOTIFY_VALUES,
  DELEGATION_SEND_MODE_VALUES,
  DELEGATION_STATUS_VALUES,
  DELEGATION_WAIT_FOR_VALUES,
  delegationToolMetadata,
  type ToolExecutionContext,
} from './tool-metadata.js'
import { createWakeupToolSpecs } from './tool-specs.js'

function asOptionalBoolean(value: unknown, label: string): boolean | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') {
    throw new Error(`${label} must be a boolean`)
  }
  return value
}

function asOptionalPositiveInteger(value: unknown, label: string): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new Error(`${label} must be a positive integer`)
  }
  return value
}

function asOptionalNonNegativeInteger(value: unknown, label: string): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative integer`)
  }
  return value
}

function asOptionalNonEmptyString(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined
  return asNonEmptyString(value, label).trim()
}

function toDelegationSummary(record: DelegationRecord): DelegationSummary {
  const lastTurn = record.turns.length > 0 ? record.turns[record.turns.length - 1] : undefined
  return {
    id: record.id,
    harness: record.harness,
    status: record.status,
    turnCount: record.turns.length,
    updatedAt: record.updatedAt,
    ...(record.name === undefined ? {} : { name: record.name }),
    ...(record.groupId === undefined ? {} : { groupId: record.groupId }),
    ...(record.rootRunId === undefined ? {} : { rootRunId: record.rootRunId }),
    ...(record.parentDelegationId === undefined
      ? {}
      : { parentDelegationId: record.parentDelegationId }),
    ...(record.callerHost === undefined ? {} : { callerHost: record.callerHost }),
    ...(record.depth > 1 ? { depth: record.depth } : {}),
    ...(lastTurn?.ok === undefined ? {} : { lastTurnOk: lastTurn.ok }),
    ...(record.lastError === undefined ? {} : { lastError: record.lastError }),
  }
}

function toDelegationReceipt(record: DelegationRecord): DelegationReceipt {
  return {
    id: record.id,
    status: record.status,
    harness: record.harness,
    turnCount: record.turns.length,
    updatedAt: record.updatedAt,
    ...(record.name === undefined ? {} : { name: record.name }),
    ...(record.groupId === undefined ? {} : { groupId: record.groupId }),
    ...(record.lastError === undefined ? {} : { lastError: record.lastError }),
  }
}

/**
 * Builds the three orthogonal cross-harness delegation tools (`delegate_spawn`,
 * `delegate_send`, `delegate_manage`) backed by `DelegationService`.
 */
export function createDelegationToolSpecs(
  service: DelegationService,
): readonly CanonicalToolSpec[] {
  return bindToolHandlers(delegationToolMetadata, {
    async delegate_spawn(rawArgs, context: ToolExecutionContext) {
      const args = asRecord(rawArgs, 'args')
      const harness = asEnumValue(args.harness, DELEGATION_HARNESSES, 'harness')
      const prompt = asOptionalString(args.prompt, 'prompt')
      if (prompt === undefined || prompt.trim().length === 0) {
        throw new Error('prompt must be a non-empty string')
      }
      const parentSessionId =
        asOptionalString(args.parentSessionId, 'parentSessionId') ?? context.sessionId ?? ''
      if (parentSessionId.trim().length === 0 && context.callerDelegationId === undefined) {
        throw new Error('parentSessionId is required when no active calling session is present')
      }

      const name = asOptionalString(args.name, 'name')
      const groupId = asOptionalString(args.groupId, 'groupId')
      const cwd = asOptionalString(args.cwd, 'cwd')
      const model = asOptionalString(args.model, 'model')
      const extraArgs =
        args.extraArgs === undefined ? undefined : asAnyStringArray(args.extraArgs, 'extraArgs')
      const customCommand =
        args.customCommand === undefined
          ? undefined
          : asAnyStringArray(args.customCommand, 'customCommand')
      const customProtocol =
        args.customProtocol === undefined
          ? undefined
          : asEnumValue(args.customProtocol, CUSTOM_CLI_PROTOCOL_VALUES, 'customProtocol')
      const notify =
        args.notify === undefined
          ? undefined
          : asEnumValue(args.notify, DELEGATION_NOTIFY_VALUES, 'notify')
      const resumeSessionId = asOptionalString(args.resumeSessionId, 'resumeSessionId')

      return service.spawn({
        parentSessionId,
        harness,
        prompt,
        ...(context.callerDelegationId === undefined
          ? {}
          : { callerDelegationId: context.callerDelegationId }),
        ...(context.callerHost === undefined ? {} : { callerHost: context.callerHost }),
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

    async delegate_send(rawArgs) {
      const args = asRecord(rawArgs, 'args')
      const delegationId = asOptionalString(args.delegationId, 'delegationId')
      if (delegationId === undefined || delegationId.trim().length === 0) {
        throw new Error('delegationId must be a non-empty string')
      }
      const message = asOptionalString(args.message, 'message')
      if (message === undefined || message.trim().length === 0) {
        throw new Error('message must be a non-empty string')
      }
      const mode =
        args.mode === undefined
          ? undefined
          : asEnumValue(args.mode, DELEGATION_SEND_MODE_VALUES, 'mode')
      return service.send({
        delegationId,
        message,
        ...(mode === undefined ? {} : { mode }),
      })
    },

    async delegate_manage(rawArgs, context: ToolExecutionContext) {
      const args = asRecord(rawArgs, 'args')
      const action = String(args.action)
      const allSessions = asOptionalBoolean(args.allSessions, 'allSessions')
      const scopedSessionId = allSessions === true ? undefined : context.sessionId

      if (action === 'list') {
        const groupId = asOptionalNonEmptyString(args.groupId, 'groupId')
        const rootRunId = asOptionalNonEmptyString(args.rootRunId, 'rootRunId')
        const status =
          args.status === undefined
            ? undefined
            : asEnumValue(args.status, DELEGATION_STATUS_VALUES, 'status')
        const includeClosed = asOptionalBoolean(args.includeClosed, 'includeClosed')
        const limit = asOptionalPositiveInteger(args.limit, 'limit')

        let records = service.listDelegations({
          ...(groupId === undefined ? {} : { groupId }),
          ...(rootRunId === undefined ? {} : { rootRunId }),
          ...(status === undefined ? {} : { status }),
          ...(scopedSessionId === undefined ? {} : { parentSessionId: scopedSessionId }),
        })
        if (status === undefined && includeClosed !== true) {
          records = records.filter((r) => r.status !== 'closed' && r.status !== 'cancelled')
        }

        const totalCount = records.length
        const truncated = limit !== undefined && records.length > limit
        const sliced = limit !== undefined ? records.slice(0, limit) : records
        return {
          supportedHarnesses: service.listSupportedHarnesses(),
          delegations: sliced.map(toDelegationSummary),
          totalCount,
          ...(truncated ? { truncated: true } : {}),
        }
      }

      if (action === 'prune') {
        const delegationId = asOptionalNonEmptyString(args.delegationId, 'delegationId')
        const rawIds =
          args.delegationIds === undefined
            ? undefined
            : asStringArray(args.delegationIds, 'delegationIds', 1)
        const delegationIds =
          rawIds !== undefined
            ? delegationId !== undefined
              ? [...new Set([delegationId, ...rawIds])]
              : rawIds
            : delegationId !== undefined
              ? [delegationId]
              : undefined
        const groupId = asOptionalNonEmptyString(args.groupId, 'groupId')
        const includeFailed = asOptionalBoolean(args.includeFailed, 'includeFailed')
        const olderThanMs = asOptionalNonNegativeInteger(args.olderThanMs, 'olderThanMs')
        const parentSessionId = delegationIds === undefined ? scopedSessionId : undefined

        const result = await service.prune({
          ...(delegationIds === undefined ? {} : { delegationIds }),
          ...(groupId === undefined ? {} : { groupId }),
          ...(parentSessionId === undefined ? {} : { parentSessionId }),
          ...(includeFailed === undefined ? {} : { includeFailed }),
          ...(olderThanMs === undefined ? {} : { olderThanMs }),
        })
        return {
          prunedIds: result.prunedIds,
          prunedCount: result.prunedIds.length,
          removedOutputFiles: result.removedOutputFiles,
        }
      }

      if (action === 'wait') {
        const delegationId = asOptionalNonEmptyString(args.delegationId, 'delegationId')
        const groupId = asOptionalNonEmptyString(args.groupId, 'groupId')
        if (delegationId === undefined && groupId === undefined) {
          throw new Error('delegationId or groupId is required for action=wait')
        }
        const timeoutMs = asOptionalPositiveInteger(args.timeoutMs, 'timeoutMs')
        const waitFor =
          args.waitFor === undefined
            ? undefined
            : asEnumValue(args.waitFor, DELEGATION_WAIT_FOR_VALUES, 'waitFor')
        const parentSessionId = delegationId === undefined ? scopedSessionId : undefined

        const result = await service.wait({
          ...(delegationId === undefined ? {} : { delegationId }),
          ...(groupId === undefined ? {} : { groupId }),
          ...(parentSessionId === undefined ? {} : { parentSessionId }),
          ...(timeoutMs === undefined ? {} : { timeoutMs }),
          ...(waitFor === undefined ? {} : { waitFor }),
          ...(context.signal === undefined ? {} : { signal: context.signal }),
        })
        return {
          settled: result.settled,
          timedOut: result.timedOut,
          delegations: result.delegations.map(toDelegationSummary),
        }
      }

      if (action === 'close' || action === 'cancel') {
        const cancel = action === 'cancel'
        const delegationId = asOptionalNonEmptyString(args.delegationId, 'delegationId')
        const rawIds =
          args.delegationIds === undefined
            ? undefined
            : asStringArray(args.delegationIds, 'delegationIds', 1)
        const delegationIds =
          rawIds !== undefined
            ? delegationId !== undefined
              ? [...new Set([delegationId, ...rawIds])]
              : rawIds
            : undefined
        const groupId = asOptionalNonEmptyString(args.groupId, 'groupId')
        const rootRunId = asOptionalNonEmptyString(args.rootRunId, 'rootRunId')
        const cascade = asOptionalBoolean(args.cascade, 'cascade')

        if (
          (cancel && cascade === true) ||
          delegationIds !== undefined ||
          (delegationId === undefined && (groupId !== undefined || rootRunId !== undefined))
        ) {
          const batchIds =
            delegationIds ?? (delegationId !== undefined ? [delegationId] : undefined)
          const parentSessionId =
            batchIds === undefined && rootRunId === undefined ? scopedSessionId : undefined
          const result = await service.closeMany(
            {
              ...(batchIds === undefined ? {} : { delegationIds: batchIds }),
              ...(groupId === undefined ? {} : { groupId }),
              ...(rootRunId === undefined ? {} : { rootRunId }),
              ...(parentSessionId === undefined ? {} : { parentSessionId }),
              ...(cascade === undefined ? {} : { cascade }),
            },
            cancel,
          )
          return {
            delegations: result.delegations.map(toDelegationReceipt),
            errors: result.errors,
          }
        }

        if (delegationId === undefined) {
          throw new Error(
            `delegationId, delegationIds, groupId, or rootRunId is required for action=${action}`,
          )
        }
        return { delegation: toDelegationReceipt(await service.close(delegationId, cancel)) }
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
        const turnIndex = asOptionalPositiveInteger(args.turnIndex, 'turnIndex')
        const offset = asOptionalNonNegativeInteger(args.offset, 'offset')
        const maxChars = asOptionalPositiveInteger(args.maxChars, 'maxChars')
        const tail = asOptionalBoolean(args.tail, 'tail')
        return service.readOutput(delegationId, turnIndex, {
          ...(offset === undefined ? {} : { offset }),
          ...(maxChars === undefined ? {} : { maxChars }),
          ...(tail === undefined ? {} : { tail }),
        })
      }

      if (action === 'abort') {
        return { delegation: toDelegationReceipt(await service.abort(delegationId)) }
      }

      throw new Error(`Unsupported delegate_manage action "${action}"`)
    },
  })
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
