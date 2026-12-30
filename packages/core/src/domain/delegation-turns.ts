import type {
  DelegationGroupSummary,
  DelegationRecord,
  DelegationStatus,
  DelegationTurnRecord,
  TurnMetrics,
} from './types.js'

export interface TruncatedText {
  readonly preview: string
  readonly truncated: boolean
}

export function truncatePreview(text: string, maxChars: number): TruncatedText {
  if (text.length <= maxChars) {
    return { preview: text, truncated: false }
  }
  return {
    preview: `${text.slice(0, maxChars)}\n... [truncated ${text.length - maxChars} chars]`,
    truncated: true,
  }
}

export interface TurnSettlementPlan {
  readonly openIndexes: readonly number[]
  readonly targetIndex: number
  readonly targetTurnIndex: number
  readonly fifoQueued: boolean
}

export interface TurnSettlementOutcome {
  readonly ok: boolean
  readonly aborted?: boolean
  readonly outputPreview: string
  readonly outputFilePath?: string
  readonly error?: string
  readonly metrics?: TurnMetrics
}

/**
 * Single source of truth for selecting which open turn receives a settlement result.
 */
export function planTurnSettlement(
  turns: readonly DelegationTurnRecord[],
  fifoQueued: boolean,
): TurnSettlementPlan {
  const openIndexes: number[] = []
  for (let i = 0; i < turns.length; i++) {
    if (turns[i]?.settledAt === undefined) {
      openIndexes.push(i)
    }
  }
  const targetIndex = fifoQueued
    ? (openIndexes[0] ?? turns.length - 1)
    : (openIndexes[openIndexes.length - 1] ?? turns.length - 1)
  const targetTurnIndex = targetIndex >= 0 ? (turns[targetIndex]?.turnIndex ?? 1) : 1
  return { openIndexes, targetIndex, targetTurnIndex, fifoQueued }
}

export function applyTurnSettlement(
  turns: readonly DelegationTurnRecord[],
  plan: TurnSettlementPlan,
  settledAt: string,
  outcome: TurnSettlementOutcome,
): {
  readonly turns: DelegationTurnRecord[]
  readonly nextStatus: DelegationStatus
} {
  if (turns.length === 0) {
    return {
      turns: [
        {
          turnIndex: 1,
          sentAt: settledAt,
          promptPreview: '',
          settledAt,
          ok: outcome.ok,
          outputPreview: outcome.outputPreview,
          ...(outcome.aborted === undefined ? {} : { aborted: outcome.aborted }),
          ...(outcome.outputFilePath === undefined
            ? {}
            : { outputFilePath: outcome.outputFilePath }),
          ...(outcome.error === undefined ? {} : { error: outcome.error }),
          ...(outcome.metrics === undefined ? {} : { metrics: outcome.metrics }),
        },
      ],
      nextStatus: 'idle',
    }
  }

  const next = [...turns]
  if (plan.fifoQueued && plan.openIndexes.length > 0) {
    const target = next[plan.targetIndex]
    if (target !== undefined) {
      next[plan.targetIndex] = {
        ...target,
        settledAt,
        ok: outcome.ok,
        outputPreview: outcome.outputPreview,
        ...(outcome.aborted === undefined ? {} : { aborted: outcome.aborted }),
        ...(outcome.outputFilePath === undefined ? {} : { outputFilePath: outcome.outputFilePath }),
        ...(outcome.error === undefined ? {} : { error: outcome.error }),
        ...(outcome.metrics === undefined ? {} : { metrics: outcome.metrics }),
      }
    }
    const hasRemainingOpenTurn = next.some((turn) => turn.settledAt === undefined)
    return { turns: next, nextStatus: hasRemainingOpenTurn ? 'running' : 'idle' }
  }

  // Whole-drain settlement (Pi / DSH / final queued turn): coalesce earlier open turns
  // and attach the authoritative output to the target turn.
  for (const idx of plan.openIndexes) {
    if (idx === plan.targetIndex) continue
    const earlier = next[idx]
    if (earlier !== undefined) {
      next[idx] = {
        ...earlier,
        settledAt,
        ok: outcome.ok,
        outputPreview: '(coalesced into subsequent settled turn)',
      }
    }
  }
  const target = next[plan.targetIndex]
  if (target !== undefined) {
    next[plan.targetIndex] = {
      ...target,
      settledAt,
      ok: outcome.ok,
      outputPreview: outcome.outputPreview,
      ...(outcome.aborted === undefined ? {} : { aborted: outcome.aborted }),
      ...(outcome.outputFilePath === undefined ? {} : { outputFilePath: outcome.outputFilePath }),
      ...(outcome.error === undefined ? {} : { error: outcome.error }),
      ...(outcome.metrics === undefined ? {} : { metrics: outcome.metrics }),
    }
  }
  return { turns: next, nextStatus: 'idle' }
}

export function markAllOpenTurnsFailed(
  turns: readonly DelegationTurnRecord[],
  settledAt: string,
  error: string,
): DelegationTurnRecord[] {
  return turns.map((turn) =>
    turn.settledAt !== undefined ? turn : { ...turn, settledAt, ok: false, error },
  )
}

export function markTurnIndexFailed(
  turns: readonly DelegationTurnRecord[],
  turnIndex: number,
  settledAt: string,
  error: string,
): DelegationTurnRecord[] {
  return turns.map((turn) =>
    turn.turnIndex === turnIndex && turn.settledAt === undefined
      ? { ...turn, settledAt, ok: false, error }
      : turn,
  )
}

export function computeGroupSummary(
  records: readonly DelegationRecord[],
  parentSessionId: string,
  groupId: string,
  parentDelegationId?: string,
): DelegationGroupSummary {
  let total = 0
  let starting = 0
  let running = 0
  let idle = 0
  let closed = 0
  let cancelled = 0
  let failed = 0
  for (const r of records) {
    if (r.parentSessionId !== parentSessionId || r.groupId !== groupId) continue
    if (r.parentDelegationId !== parentDelegationId) continue
    total += 1
    switch (r.status) {
      case 'starting':
        starting += 1
        break
      case 'running':
        running += 1
        break
      case 'idle':
        idle += 1
        break
      case 'closed':
        closed += 1
        break
      case 'cancelled':
        cancelled += 1
        break
      case 'failed':
        failed += 1
        break
    }
  }
  return { total, starting, running, idle, closed, cancelled, failed }
}
