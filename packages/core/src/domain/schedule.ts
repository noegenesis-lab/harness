import type { RuleDriver } from './types.js'

interface CronField {
  readonly values: ReadonlySet<number>
  readonly isWildcard: boolean
}

interface ParsedCron {
  readonly minute: CronField
  readonly hour: CronField
  readonly dayOfMonth: CronField
  readonly month: CronField
  readonly dayOfWeek: CronField
}

function parseStrictInt(raw: string, label: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Invalid cron integer "${raw}" in ${label}`)
  }
  return Number.parseInt(raw, 10)
}

function parseCronField(
  expr: string,
  min: number,
  max: number,
  normalizeSevenToZero = false,
): CronField {
  const trimmed = expr.trim()
  if (trimmed === '*') {
    const all = new Set<number>()
    for (let v = min; v <= max; v++) all.add(v)
    return { values: all, isWildcard: true }
  }

  const values = new Set<number>()
  for (const part of trimmed.split(',')) {
    const slashParts = part.split('/')
    if (slashParts.length > 2) {
      throw new Error(`Invalid cron field segment "${part}"`)
    }
    const [rangePart, stepPart] = slashParts
    if (rangePart === undefined || rangePart.length === 0) {
      throw new Error(`Invalid cron field segment "${part}"`)
    }
    const step = stepPart === undefined ? 1 : parseStrictInt(stepPart, `"${part}"`)
    if (!Number.isInteger(step) || step <= 0) {
      throw new Error(`Invalid cron step "${stepPart}"`)
    }

    let start: number
    let end: number
    if (rangePart === '*') {
      start = min
      end = max
    } else if (rangePart.includes('-')) {
      const dashParts = rangePart.split('-')
      if (dashParts.length !== 2) {
        throw new Error(`Invalid cron range "${rangePart}"`)
      }
      const [s, e] = dashParts
      if (s === undefined || e === undefined) throw new Error(`Invalid cron range "${rangePart}"`)
      start = parseStrictInt(s, `"${rangePart}"`)
      end = parseStrictInt(e, `"${rangePart}"`)
    } else {
      start = parseStrictInt(rangePart, `"${part}"`)
      end = stepPart === undefined ? start : max
    }

    if (
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < min ||
      end > max ||
      start > end
    ) {
      throw new Error(`Cron value out of range [${min}, ${max}] in "${part}"`)
    }

    for (let v = start; v <= end; v += step) {
      values.add(normalizeSevenToZero && v === 7 ? 0 : v)
    }
  }

  if (values.size === 0) {
    throw new Error(`Cron field "${expr}" matched no values`)
  }
  return { values, isWildcard: false }
}

/** Parse a standard 5-field cron expression (`min hour dom month dow`, local time). */
export function parseCronExpression(expression: string): ParsedCron {
  const parts = expression.trim().split(/\s+/)
  const [minPart, hourPart, domPart, monthPart, dowPart] = parts
  if (
    parts.length !== 5 ||
    minPart === undefined ||
    hourPart === undefined ||
    domPart === undefined ||
    monthPart === undefined ||
    dowPart === undefined
  ) {
    throw new Error(`Cron expression must have 5 fields, got ${parts.length}: "${expression}"`)
  }
  return {
    minute: parseCronField(minPart, 0, 59),
    hour: parseCronField(hourPart, 0, 23),
    dayOfMonth: parseCronField(domPart, 1, 31),
    month: parseCronField(monthPart, 1, 12),
    dayOfWeek: parseCronField(dowPart, 0, 7, true),
  }
}

/**
 * Compute the next matching epoch ms strictly after `afterMs` for a 5-field cron expression.
 * Searches up to 4 years ahead to cover leap-day schedules cleanly.
 */
export function nextCronOccurrence(expression: string, afterMs: number): number {
  const cron = parseCronExpression(expression)
  const candidate = new Date(afterMs)
  candidate.setSeconds(0, 0)
  candidate.setMinutes(candidate.getMinutes() + 1)

  const maxYear = candidate.getFullYear() + 4
  while (candidate.getFullYear() <= maxYear) {
    const month = candidate.getMonth() + 1
    if (!cron.month.values.has(month)) {
      candidate.setMonth(candidate.getMonth() + 1, 1)
      candidate.setHours(0, 0, 0, 0)
      continue
    }

    const domMatch = cron.dayOfMonth.values.has(candidate.getDate())
    const dowMatch = cron.dayOfWeek.values.has(candidate.getDay())
    const dayMatches =
      cron.dayOfMonth.isWildcard && cron.dayOfWeek.isWildcard
        ? true
        : cron.dayOfMonth.isWildcard
          ? dowMatch
          : cron.dayOfWeek.isWildcard
            ? domMatch
            : domMatch || dowMatch

    if (!dayMatches) {
      candidate.setDate(candidate.getDate() + 1)
      candidate.setHours(0, 0, 0, 0)
      continue
    }

    if (!cron.hour.values.has(candidate.getHours())) {
      candidate.setHours(candidate.getHours() + 1, 0, 0, 0)
      continue
    }

    if (!cron.minute.values.has(candidate.getMinutes())) {
      candidate.setMinutes(candidate.getMinutes() + 1, 0, 0)
      continue
    }

    return candidate.getTime()
  }

  throw new Error(`Cron expression "${expression}" has no occurrence within 4 years`)
}

/**
 * Compute the earliest next scheduled run ISO timestamp for a rule.
 * If `overrideDelayMs` is supplied by the script's `nextRunAfterMs`, it takes precedence.
 */
export function computeNextRunAt(
  drivers: readonly RuleDriver[],
  nowMs: number,
  overrideDelayMs?: number,
): string | undefined {
  if (overrideDelayMs !== undefined) {
    return new Date(nowMs + Math.max(0, overrideDelayMs)).toISOString()
  }

  let earliest: number | undefined
  for (const driver of drivers) {
    let nextMs: number | undefined
    switch (driver.kind) {
      case 'interval':
        nextMs = nowMs + driver.intervalMs
        break
      case 'cron':
        nextMs = nextCronOccurrence(driver.expression, nowMs)
        break
      case 'once': {
        const ts = Date.parse(driver.runAt)
        if (Number.isFinite(ts) && ts > nowMs) {
          nextMs = ts
        }
        break
      }
      case 'turn_end':
      case 'event':
        break
    }
    if (nextMs !== undefined && (earliest === undefined || nextMs < earliest)) {
      earliest = nextMs
    }
  }

  return earliest === undefined ? undefined : new Date(earliest).toISOString()
}
