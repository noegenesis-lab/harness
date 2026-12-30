import { createHash } from 'node:crypto'
import { computeGroupSummary } from '../domain/delegation-turns.js'
import type {
  DelegationEventPayload,
  DelegationHarness,
  DelegationNotifyMode,
  DelegationRecord,
  RuleTarget,
  TurnMetrics,
} from '../domain/types.js'
import { KeyedQueue } from './keyed-queue.js'
import type { DelegationRepository } from './ports.js'
import type { WakeupService } from './wakeup-service.js'

export type DelegationWakeupHost = Pick<
  WakeupService,
  'putRule' | 'getRule' | 'completeRule' | 'ingestContextEvent'
>

export interface BuiltDelegationEvent {
  readonly source: string
  readonly type: 'turn_settled' | 'failed' | 'exited' | 'progress'
  readonly payload: DelegationEventPayload
}

function sanitizeFragment(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return cleaned.length > 0 ? cleaned.slice(0, 32) : 'task'
}

export function computeGroupRuleId(
  parentSessionId: string,
  groupId: string,
  parentDelegationId?: string,
): string {
  const owner =
    parentDelegationId !== undefined ? `delegation:${parentDelegationId}` : parentSessionId
  const scopeHash = createHash('sha256').update(`${owner}\0${groupId}`).digest('hex').slice(0, 8)
  return `delegate-group-${sanitizeFragment(groupId)}-${scopeHash}`
}

export function groupCoordinationKey(
  parentSessionId: string,
  groupId: string,
  parentDelegationId?: string,
): string {
  const owner =
    parentDelegationId !== undefined ? `delegation:${parentDelegationId}` : parentSessionId
  return `group:${owner}\0${groupId}`
}

/**
 * Cohesive internal manager for auto-bound delegation notification rules (`on_turn`,
 * `on_group_settled`) and ordered out-of-lock `ContextEvent` delivery.
 */
export class DelegationNotificationManager {
  private readonly deliveryQueue = new KeyedQueue()

  constructor(
    private readonly repository: DelegationRepository,
    private readonly wakeupHost: DelegationWakeupHost,
  ) {}

  async bindRuleForSpawn(options: {
    readonly delegationId: string
    readonly parentSessionId: string
    readonly parentDelegationId?: string
    readonly harness: DelegationHarness
    readonly notifyMode: DelegationNotifyMode
    readonly name?: string
    readonly groupId?: string
  }): Promise<{ readonly notifyRuleId?: string; readonly createdDedicatedRule: boolean }> {
    const target: RuleTarget =
      options.parentDelegationId !== undefined
        ? { kind: 'delegation', delegationId: options.parentDelegationId }
        : { kind: 'session', sessionId: options.parentSessionId }

    if (options.notifyMode === 'on_turn') {
      const ruleId = `delegate-notify-${options.delegationId}`
      await this.wakeupHost.putRule({
        id: ruleId,
        name: `Delegate notify (${options.name ?? options.delegationId})`,
        description: `Auto-bound notification rule for delegation ${options.delegationId} (${options.harness}).`,
        target,
        trigger: {
          ref: { kind: 'builtin', builtin: 'delegation_notify' },
          params: { mode: 'on_turn', delegationId: options.delegationId },
        },
        drivers: [{ kind: 'event', source: `delegation:${options.delegationId}` }],
      })
      return { notifyRuleId: ruleId, createdDedicatedRule: true }
    }

    if (options.notifyMode === 'on_group_settled' && options.groupId !== undefined) {
      const ruleId = computeGroupRuleId(
        options.parentSessionId,
        options.groupId,
        options.parentDelegationId,
      )
      const existingRule = this.wakeupHost.getRule(ruleId)
      if (existingRule === undefined || existingRule.status === 'completed') {
        await this.wakeupHost.putRule({
          id: ruleId,
          name: `Delegate group notify (${options.groupId})`,
          description: `Auto-bound fan-out settlement rule for delegation group "${options.groupId}".`,
          target,
          trigger: {
            ref: { kind: 'builtin', builtin: 'delegation_notify' },
            params: {
              mode: 'on_group_settled',
              groupId: options.groupId,
              parentSessionId: options.parentSessionId,
              ...(options.parentDelegationId === undefined
                ? {}
                : { parentDelegationId: options.parentDelegationId }),
            },
          },
          drivers: [{ kind: 'event', source: 'delegation:*' }],
          enabled: true,
        })
      }
      return { notifyRuleId: ruleId, createdDedicatedRule: false }
    }

    return { createdDedicatedRule: false }
  }

  async completeRuleOnClose(record: DelegationRecord): Promise<void> {
    if (record.notifyRuleId === undefined) return
    if (record.notifyMode === 'on_turn') {
      await this.wakeupHost.completeRule(record.notifyRuleId).catch(() => {})
      return
    }
    if (record.notifyMode === 'on_group_settled' && record.groupId !== undefined) {
      const allGroupDone = this.repository
        .listDelegations()
        .filter(
          (r) =>
            r.parentSessionId === record.parentSessionId &&
            r.groupId === record.groupId &&
            r.parentDelegationId === record.parentDelegationId,
        )
        .every((r) => r.status === 'closed' || r.status === 'cancelled')
      if (allGroupDone) {
        await this.wakeupHost.completeRule(record.notifyRuleId).catch(() => {})
      }
    }
  }

  async completeDedicatedRule(ruleId: string): Promise<void> {
    await this.wakeupHost.completeRule(ruleId).catch(() => {})
  }

  buildEvent(
    record: DelegationRecord,
    type: BuiltDelegationEvent['type'],
    details: {
      readonly turnIndex?: number | undefined
      readonly ok?: boolean | undefined
      readonly aborted?: boolean | undefined
      readonly outputPreview?: string | undefined
      readonly outputFilePath?: string | undefined
      readonly error?: string | undefined
      readonly metrics?: TurnMetrics | undefined
    },
  ): BuiltDelegationEvent {
    const groupSummary =
      record.groupId === undefined
        ? undefined
        : computeGroupSummary(
            this.repository.listDelegations(),
            record.parentSessionId,
            record.groupId,
            record.parentDelegationId,
          )

    const payload: DelegationEventPayload = {
      delegationId: record.id,
      parentSessionId: record.parentSessionId,
      harness: record.harness,
      status: record.status,
      ...(record.rootRunId === undefined ? {} : { rootRunId: record.rootRunId }),
      ...(record.parentDelegationId === undefined
        ? {}
        : { parentDelegationId: record.parentDelegationId }),
      ...(record.callerHost === undefined ? {} : { callerHost: record.callerHost }),
      ...(record.groupId === undefined ? {} : { groupId: record.groupId }),
      ...(record.name === undefined ? {} : { name: record.name }),
      ...(details.turnIndex === undefined ? {} : { turnIndex: details.turnIndex }),
      ...(details.ok === undefined ? {} : { ok: details.ok }),
      ...(details.aborted === undefined ? {} : { aborted: details.aborted }),
      ...(details.outputPreview === undefined ? {} : { outputPreview: details.outputPreview }),
      ...(details.outputFilePath === undefined ? {} : { outputFilePath: details.outputFilePath }),
      ...(details.error === undefined ? {} : { error: details.error }),
      ...(details.metrics === undefined ? {} : { metrics: details.metrics }),
      ...(groupSummary === undefined ? {} : { groupSummary }),
    }

    return {
      source: `delegation:${record.id}`,
      type,
      payload,
    }
  }

  deliver(
    record: Pick<DelegationRecord, 'id' | 'parentSessionId' | 'groupId' | 'parentDelegationId'>,
    event: BuiltDelegationEvent,
    isDisposed: () => boolean,
  ): Promise<void> {
    // Isolate progress updates so slow observers never delay settlement events;
    // serialize grouped settlements on `(owner, groupId)` so staged partials
    // always arrive before the final zero-active-member wakeup.
    const queueKey =
      event.type === 'progress'
        ? `progress:${record.id}`
        : record.groupId !== undefined
          ? groupCoordinationKey(record.parentSessionId, record.groupId, record.parentDelegationId)
          : `delegation:${record.id}`
    return this.deliveryQueue.enqueue(queueKey, async () => {
      if (isDisposed()) return
      await this.wakeupHost.ingestContextEvent(event)
    })
  }
}
