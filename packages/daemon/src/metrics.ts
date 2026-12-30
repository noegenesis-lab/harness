import type { DelegationRecord, DelegationStatus } from '@noegenesis/harness-core'

export interface MetricsTotals {
  readonly turns: number
  readonly durationMs: number
  readonly inputTokens: number
  readonly outputTokens: number
  readonly cacheTokens: number
  readonly costUsd: number
  readonly toolCallCount: number
}

export interface MetricsSummary {
  readonly delegationCount: number
  readonly activeCount: number
  readonly byStatus: Readonly<Partial<Record<DelegationStatus, number>>>
  readonly byHarness: Readonly<
    Record<string, { readonly delegations: number; readonly totals: MetricsTotals }>
  >
  readonly totals: MetricsTotals
}

function emptyTotals(): {
  turns: number
  durationMs: number
  inputTokens: number
  outputTokens: number
  cacheTokens: number
  costUsd: number
  toolCallCount: number
} {
  return {
    turns: 0,
    durationMs: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheTokens: 0,
    costUsd: 0,
    toolCallCount: 0,
  }
}

/**
 * Aggregate persisted delegation status counts and `TurnMetrics` across harnesses.
 */
export function summarizeMetrics(records: readonly DelegationRecord[]): MetricsSummary {
  const totals = emptyTotals()
  const byStatus: Partial<Record<DelegationStatus, number>> = {}
  const byHarness: Record<string, { delegations: number; totals: ReturnType<typeof emptyTotals> }> =
    {}
  let activeCount = 0

  for (const record of records) {
    byStatus[record.status] = (byStatus[record.status] ?? 0) + 1
    if (record.status === 'starting' || record.status === 'running') {
      activeCount += 1
    }
    let bucket = byHarness[record.harness]
    if (bucket === undefined) {
      bucket = {
        delegations: 0,
        totals: emptyTotals(),
      }
      byHarness[record.harness] = bucket
    }
    bucket.delegations += 1

    for (const turn of record.turns) {
      totals.turns += 1
      bucket.totals.turns += 1
      const m = turn.metrics
      if (m === undefined) continue
      if (m.durationMs !== undefined) {
        totals.durationMs += m.durationMs
        bucket.totals.durationMs += m.durationMs
      }
      if (m.inputTokens !== undefined) {
        totals.inputTokens += m.inputTokens
        bucket.totals.inputTokens += m.inputTokens
      }
      if (m.outputTokens !== undefined) {
        totals.outputTokens += m.outputTokens
        bucket.totals.outputTokens += m.outputTokens
      }
      if (m.cacheTokens !== undefined) {
        totals.cacheTokens += m.cacheTokens
        bucket.totals.cacheTokens += m.cacheTokens
      }
      if (m.costUsd !== undefined) {
        totals.costUsd += m.costUsd
        bucket.totals.costUsd += m.costUsd
      }
      if (m.toolCallCount !== undefined) {
        totals.toolCallCount += m.toolCallCount
        bucket.totals.toolCallCount += m.toolCallCount
      }
    }
  }

  return {
    delegationCount: records.length,
    activeCount,
    byStatus,
    byHarness,
    totals,
  }
}
