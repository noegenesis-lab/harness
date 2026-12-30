import type { TurnMetrics } from '../../domain/types.js'

function asNonNegativeFinite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

function asNonEmptyModel(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function readNestedNumber(
  obj: Record<string, unknown>,
  keys: readonly string[],
): number | undefined {
  for (const key of keys) {
    const direct = asNonNegativeFinite(obj[key])
    if (direct !== undefined) return direct
  }
  return undefined
}

/**
 * Normalize best-effort telemetry fields from heterogeneous driver usage payloads.
 * Fields absent from the host payload remain omitted rather than coerced to zero.
 */
export function buildTurnMetrics(input: {
  readonly durationMs?: number | undefined
  readonly usage?: unknown
  readonly toolCallCount?: number | undefined
  readonly model?: unknown
}): TurnMetrics | undefined {
  const usageObj =
    typeof input.usage === 'object' && input.usage !== null && !Array.isArray(input.usage)
      ? (input.usage as Record<string, unknown>)
      : undefined

  const durationMs = asNonNegativeFinite(input.durationMs)
  const toolCallCount =
    input.toolCallCount !== undefined && input.toolCallCount > 0
      ? asNonNegativeFinite(input.toolCallCount)
      : undefined
  const model = asNonEmptyModel(input.model) ?? asNonEmptyModel(usageObj?.model)

  let inputTokens: number | undefined
  let outputTokens: number | undefined
  let cacheTokens: number | undefined
  let costUsd: number | undefined

  if (usageObj !== undefined) {
    inputTokens = readNestedNumber(usageObj, [
      'inputTokens',
      'input_tokens',
      'input',
      'promptTokens',
      'prompt_tokens',
    ])
    outputTokens = readNestedNumber(usageObj, [
      'outputTokens',
      'output_tokens',
      'output',
      'completionTokens',
      'completion_tokens',
    ])
    const cacheRead = readNestedNumber(usageObj, [
      'cacheTokens',
      'cache_tokens',
      'cachedInputTokens',
      'cached_input_tokens',
      'cacheRead',
      'cache_read_input_tokens',
    ])
    const cacheWrite = readNestedNumber(usageObj, ['cacheWrite', 'cache_creation_input_tokens'])
    if (cacheRead !== undefined || cacheWrite !== undefined) {
      cacheTokens = (cacheRead ?? 0) + (cacheWrite ?? 0)
    }

    const directCost = readNestedNumber(usageObj, ['costUsd', 'cost_usd'])
    if (directCost !== undefined) {
      costUsd = directCost
    } else if (typeof usageObj.cost === 'number') {
      costUsd = asNonNegativeFinite(usageObj.cost)
    } else if (
      typeof usageObj.cost === 'object' &&
      usageObj.cost !== null &&
      !Array.isArray(usageObj.cost)
    ) {
      costUsd = asNonNegativeFinite((usageObj.cost as Record<string, unknown>).total)
    }
  }

  const metrics: TurnMetrics = {
    ...(durationMs === undefined ? {} : { durationMs }),
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(outputTokens === undefined ? {} : { outputTokens }),
    ...(cacheTokens === undefined ? {} : { cacheTokens }),
    ...(costUsd === undefined ? {} : { costUsd }),
    ...(toolCallCount === undefined ? {} : { toolCallCount }),
    ...(model === undefined ? {} : { model }),
  }
  return Object.keys(metrics).length > 0 ? metrics : undefined
}
