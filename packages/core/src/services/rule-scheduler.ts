import type { ContextEvent, WakeupPluginConfig } from '../domain/types.js'
import type { Clock, Logger, WakeupStateRepository } from './ports.js'

const MAX_TIMER_DELAY_MS = 60_000
const MAX_DEDUPE_KEYS = 2_048

interface PendingBatch {
  readonly events: ContextEvent[]
  readonly timer: ReturnType<typeof setTimeout>
}

export interface RuleSchedulerCallbacks {
  readonly onTimerRuleDue: (ruleId: string) => Promise<unknown>
  readonly onEventBatchReady: (ruleId: string, events: readonly ContextEvent[]) => Promise<unknown>
}

/**
 * Cohesive internal scheduler managing timer wakeups, due-run claiming, event batching,
 * and bounded event deduplication.
 */
export class RuleScheduler {
  private scheduleTimer: ReturnType<typeof setTimeout> | undefined
  private readonly claimedTimerRuns = new Map<string, string>()
  private readonly pendingBatches = new Map<string, PendingBatch>()
  private readonly seenDedupeKeys: string[] = []
  private readonly seenDedupeSet = new Set<string>()
  private started = false
  private disposed = false

  constructor(
    private readonly repository: WakeupStateRepository,
    private readonly clock: Clock,
    private readonly config: WakeupPluginConfig,
    private readonly callbacks: RuleSchedulerCallbacks,
    private readonly logger: Logger,
  ) {}

  start(): void {
    if (this.started || this.disposed) return
    this.started = true
    this.arm()
  }

  dispose(): void {
    this.disposed = true
    if (this.scheduleTimer !== undefined) {
      clearTimeout(this.scheduleTimer)
      this.scheduleTimer = undefined
    }
    for (const batch of this.pendingBatches.values()) {
      clearTimeout(batch.timer)
    }
    this.pendingBatches.clear()
    this.claimedTimerRuns.clear()
  }

  isDuplicate(source: string, dedupeKey: string): boolean {
    const compositeKey = `${source}::${dedupeKey}`
    if (this.seenDedupeSet.has(compositeKey)) {
      return true
    }
    this.seenDedupeSet.add(compositeKey)
    this.seenDedupeKeys.push(compositeKey)
    if (this.seenDedupeKeys.length > MAX_DEDUPE_KEYS) {
      const oldest = this.seenDedupeKeys.shift()
      if (oldest !== undefined) this.seenDedupeSet.delete(oldest)
    }
    return false
  }

  enqueueEventBatch(ruleId: string, event: ContextEvent, windowMs: number): void {
    const existing = this.pendingBatches.get(ruleId)
    if (existing !== undefined) {
      existing.events.push(event)
      return
    }
    const batch: PendingBatch = {
      events: [event],
      timer: setTimeout(() => {
        const current = this.pendingBatches.get(ruleId)
        this.pendingBatches.delete(ruleId)
        if (current !== undefined && !this.disposed) {
          void this.callbacks.onEventBatchReady(ruleId, current.events).catch((error: unknown) => {
            this.logger.error(
              `Event batch evaluation for rule "${ruleId}" failed: ${error instanceof Error ? error.message : String(error)}`,
            )
          })
        }
      }, windowMs),
    }
    batch.timer.unref?.()
    this.pendingBatches.set(ruleId, batch)
  }

  clearPendingBatch(ruleId: string): void {
    const batch = this.pendingBatches.get(ruleId)
    if (batch !== undefined) {
      clearTimeout(batch.timer)
      this.pendingBatches.delete(ruleId)
    }
  }

  arm(): void {
    if (!this.started || this.disposed) return
    if (this.scheduleTimer !== undefined) {
      clearTimeout(this.scheduleTimer)
      this.scheduleTimer = undefined
    }
    if (this.config.paused === true) return

    const nowMs = this.clock.now()
    let earliestMs: number | undefined
    for (const rule of this.repository.listRules()) {
      if (rule.status !== 'active' || rule.nextRunAt === undefined) continue
      if (this.claimedTimerRuns.get(rule.id) === rule.nextRunAt) continue
      const ts = Date.parse(rule.nextRunAt)
      if (!Number.isFinite(ts)) continue
      if (earliestMs === undefined || ts < earliestMs) {
        earliestMs = ts
      }
    }
    if (earliestMs === undefined) return

    const delayMs = Math.max(0, Math.min(earliestMs - nowMs, MAX_TIMER_DELAY_MS))
    this.scheduleTimer = setTimeout(() => {
      this.scheduleTimer = undefined
      void this.tickDueRules().catch((error: unknown) => {
        this.logger.error(
          `Scheduled rule tick failed: ${error instanceof Error ? error.message : String(error)}`,
        )
      })
    }, delayMs)
    this.scheduleTimer.unref?.()
  }

  async tickDueRules(): Promise<void> {
    if (this.disposed || this.config.paused === true) return
    const nowMs = this.clock.now()
    const dueRuns: Array<{ readonly id: string; readonly runAt: string }> = []

    for (const rule of this.repository.listRules()) {
      if (rule.status !== 'active' || rule.nextRunAt === undefined) continue
      const ts = Date.parse(rule.nextRunAt)
      if (!Number.isFinite(ts) || ts > nowMs) continue
      if (this.claimedTimerRuns.get(rule.id) === rule.nextRunAt) continue
      this.claimedTimerRuns.set(rule.id, rule.nextRunAt)
      dueRuns.push({ id: rule.id, runAt: rule.nextRunAt })
    }

    if (dueRuns.length > 0) {
      await Promise.allSettled(
        dueRuns.map(({ id, runAt }) =>
          this.callbacks.onTimerRuleDue(id).finally(() => {
            if (this.claimedTimerRuns.get(id) === runAt) {
              this.claimedTimerRuns.delete(id)
            }
          }),
        ),
      )
    }
    this.arm()
  }
}
