import { asAnyStringArray, asEnumValue, asOptionalString, asRecord } from '../domain/parse-utils.js'
import { DELEGATION_HARNESSES } from '../domain/types.js'
import type { DelegationService } from '../services/delegation-service.js'
import type { WakeupService } from '../services/wakeup-service.js'
import {
  bindToolHandlers,
  type CanonicalToolSpec,
  CUSTOM_CLI_PROTOCOL_VALUES,
  DELEGATION_NOTIFY_VALUES,
  DELEGATION_SEND_MODE_VALUES,
  DELEGATION_STATUS_VALUES,
  delegationToolMetadata,
  type ToolExecutionContext,
} from './tool-metadata.js'
import { createWakeupToolSpecs } from './tool-specs.js'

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
        asOptionalString(args.parentSessionId, 'parentSessionId') ?? context.sessionId
      if (parentSessionId === undefined || parentSessionId.trim().length === 0) {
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

    async delegate_manage(rawArgs) {
      const args = asRecord(rawArgs, 'args')
      const action = String(args.action)

      if (action === 'list') {
        const groupId = asOptionalString(args.groupId, 'groupId')
        const status =
          args.status === undefined
            ? undefined
            : asEnumValue(args.status, DELEGATION_STATUS_VALUES, 'status')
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
