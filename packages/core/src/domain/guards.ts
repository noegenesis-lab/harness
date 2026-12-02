import type { RuleRecord, WakeupAction, WakeupPluginConfig } from './types.js'

export interface GuardCheckResult {
  readonly allowed: boolean
  readonly reason?: string
  readonly shouldComplete?: boolean
}

const ONE_HOUR_MS = 3_600_000

/**
 * Evaluate optional guardrails before executing or waking a rule.
 * By design (maximum agent freedom), no limits are enforced unless explicitly configured.
 */
export function checkPreEvaluationGuards(
  rule: RuleRecord,
  nowMs: number,
  config: WakeupPluginConfig,
  isManual: boolean,
): GuardCheckResult {
  if (config.paused === true && !isManual) {
    return { allowed: false, reason: 'plugin_paused' }
  }
  if (rule.status !== 'active' && !isManual) {
    return { allowed: false, reason: `rule_${rule.status}` }
  }
  if (rule.limits?.ttlAt !== undefined) {
    const ttlMs = Date.parse(rule.limits.ttlAt)
    if (Number.isFinite(ttlMs) && nowMs >= ttlMs) {
      return { allowed: false, reason: 'ttl_expired', shouldComplete: true }
    }
  }
  return { allowed: true }
}

/**
 * Evaluate optional wakeup-specific limits (cooldown, hourly budget).
 * Only applies to waking actions (`followup` / `steer`); `noop`, `stage`, and `inject` are never blocked.
 */
export function checkWakeupActionGuards(
  rule: RuleRecord,
  action: WakeupAction,
  nowMs: number,
): GuardCheckResult {
  if (action !== 'followup' && action !== 'steer') {
    return { allowed: true }
  }

  const limits = rule.limits
  if (limits === undefined) return { allowed: true }

  const validWakeups = sortValidWakeups(rule.wakeupTimestamps)
  const lastTimestamp = validWakeups[validWakeups.length - 1]
  if (limits.cooldownMs !== undefined && lastTimestamp !== undefined) {
    const lastMs = Date.parse(lastTimestamp)
    if (Number.isFinite(lastMs) && nowMs - lastMs < limits.cooldownMs) {
      return { allowed: false, reason: 'cooldown' }
    }
  }

  const recentWakeups = pruneHourlyWakeups(validWakeups, nowMs)
  if (limits.maxWakeupsPerHour !== undefined && recentWakeups.length >= limits.maxWakeupsPerHour) {
    return { allowed: false, reason: 'max_wakeups_per_hour' }
  }

  return { allowed: true }
}

function sortValidWakeups(timestamps: readonly string[]): string[] {
  return timestamps
    .filter((iso) => Number.isFinite(Date.parse(iso)))
    .sort((a, b) => Date.parse(a) - Date.parse(b))
}

/** Keep only wakeup timestamps within the trailing retention window (sorted ascending). */
export function pruneWakeupTimestamps(
  timestamps: readonly string[],
  nowMs: number,
  retentionMs: number,
): string[] {
  const cutoff = nowMs - Math.max(ONE_HOUR_MS, retentionMs)
  return timestamps
    .filter((iso) => {
      const ms = Date.parse(iso)
      return Number.isFinite(ms) && ms > cutoff
    })
    .sort((a, b) => Date.parse(a) - Date.parse(b))
}

/** Keep only wakeup timestamps within the trailing 1-hour window (sorted ascending). */
export function pruneHourlyWakeups(timestamps: readonly string[], nowMs: number): string[] {
  return pruneWakeupTimestamps(timestamps, nowMs, ONE_HOUR_MS)
}

/** Check whether consecutive script failures reached an explicitly configured pause threshold. */
export function shouldPauseOnError(rule: RuleRecord, nextConsecutiveErrors: number): boolean {
  const maxErrors = rule.limits?.maxConsecutiveErrors
  return maxErrors !== undefined && nextConsecutiveErrors >= maxErrors
}
