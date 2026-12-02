import { parseScriptRef } from './schema.ts'
import type {
  ContextBlock,
  DynamicContextInvocation,
  WakeupAction,
  WakeupScriptDecision,
} from './types.ts'

const VALID_ACTIONS = new Set<WakeupAction>(['noop', 'stage', 'inject', 'followup', 'steer'])
const MAX_STDERR_PREVIEW = 1_500

export type ParsedDecisionResult =
  | {
      readonly ok: true
      readonly decision: WakeupScriptDecision
      readonly stderrPreview?: string
    }
  | {
      readonly ok: false
      readonly error: string
      readonly stderrPreview?: string
    }

function truncateStderr(stderr: string): string | undefined {
  const trimmed = stderr.trim()
  if (trimmed.length === 0) return undefined
  if (trimmed.length <= MAX_STDERR_PREVIEW) return trimmed
  return `${trimmed.slice(0, MAX_STDERR_PREVIEW)}...(truncated)`
}

function normalizeContextBlocks(raw: unknown): ContextBlock[] {
  if (typeof raw === 'string') {
    return raw.length === 0 ? [] : [{ content: raw }]
  }
  if (Array.isArray(raw)) {
    const blocks: ContextBlock[] = []
    for (let i = 0; i < raw.length; i++) {
      const item = raw[i]
      if (typeof item === 'string') {
        if (item.length > 0) blocks.push({ content: item })
        continue
      }
      if (typeof item !== 'object' || item === null || Array.isArray(item)) {
        throw new Error(`decision.context[${i}] must be a string or { title?, content }`)
      }
      const record = item as Record<string, unknown>
      if (typeof record.content !== 'string') {
        throw new Error(`decision.context[${i}].content must be a string`)
      }
      const title = typeof record.title === 'string' ? record.title : undefined
      blocks.push({
        ...(title === undefined ? {} : { title }),
        content: record.content,
      })
    }
    return blocks
  }
  if (typeof raw === 'object' && raw !== null) {
    const record = raw as Record<string, unknown>
    if (typeof record.content === 'string') {
      const title = typeof record.title === 'string' ? record.title : undefined
      return [{ ...(title === undefined ? {} : { title }), content: record.content }]
    }
  }
  throw new Error('decision.context must be a string, { title?, content }, or an array of blocks')
}

function normalizeInvokeContexts(raw: unknown): DynamicContextInvocation[] {
  if (!Array.isArray(raw)) {
    throw new Error('decision.invokeContexts must be an array')
  }
  const out: DynamicContextInvocation[] = []
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i]
    if (typeof item === 'string' && item.trim().length > 0) {
      out.push({ script: item })
      continue
    }
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw new Error(`decision.invokeContexts[${i}] must be a string or object`)
    }
    const record = item as Record<string, unknown>
    let script: DynamicContextInvocation['script']
    if (typeof record.script === 'string' && record.script.trim().length > 0) {
      script = record.script
    } else if (typeof record.script === 'object' && record.script !== null) {
      script = parseScriptRef(record.script, `decision.invokeContexts[${i}].script`)
    } else {
      throw new Error(
        `decision.invokeContexts[${i}].script must be a non-empty string or ScriptRef`,
      )
    }
    const title = typeof record.title === 'string' ? record.title : undefined
    let params: Record<string, unknown> | undefined
    if (record.params !== undefined) {
      if (
        typeof record.params !== 'object' ||
        record.params === null ||
        Array.isArray(record.params)
      ) {
        throw new Error(`decision.invokeContexts[${i}].params must be an object`)
      }
      params = record.params as Record<string, unknown>
    }
    out.push({
      script,
      ...(title === undefined ? {} : { title }),
      ...(params === undefined ? {} : { params }),
    })
  }
  return out
}

/**
 * Parse a rule script's stdout/exitCode/stderr into a normalized WakeupScriptDecision.
 * Empty stdout with exit code 0 gracefully resolves to `noop`.
 */
export function parseScriptDecision(
  stdout: string,
  exitCode: number | null,
  stderr: string,
): ParsedDecisionResult {
  const stderrPreview = truncateStderr(stderr)
  if (exitCode !== 0) {
    return {
      ok: false,
      error: `Script exited with code ${exitCode ?? 'null'}`,
      ...(stderrPreview === undefined ? {} : { stderrPreview }),
    }
  }

  const trimmed = stdout.trim()
  if (trimmed.length === 0) {
    return {
      ok: true,
      decision: {
        action: 'noop',
        flushStagedContext: true,
        deactivate: false,
      },
      ...(stderrPreview === undefined ? {} : { stderrPreview }),
    }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch (error: unknown) {
    return {
      ok: false,
      error: `Script stdout is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      ...(stderrPreview === undefined ? {} : { stderrPreview }),
    }
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return {
      ok: false,
      error: 'Script stdout JSON must be an object',
      ...(stderrPreview === undefined ? {} : { stderrPreview }),
    }
  }

  const obj = parsed as Record<string, unknown>
  const rawAction = obj.action ?? 'noop'
  if (typeof rawAction !== 'string' || !VALID_ACTIONS.has(rawAction as WakeupAction)) {
    return {
      ok: false,
      error: `Invalid decision.action "${String(rawAction)}"`,
      ...(stderrPreview === undefined ? {} : { stderrPreview }),
    }
  }

  try {
    let nextState: Record<string, unknown> | undefined
    if (obj.nextState !== undefined) {
      if (
        typeof obj.nextState !== 'object' ||
        obj.nextState === null ||
        Array.isArray(obj.nextState)
      ) {
        throw new Error('decision.nextState must be a plain object')
      }
      nextState = obj.nextState as Record<string, unknown>
    }

    const context = obj.context === undefined ? undefined : normalizeContextBlocks(obj.context)
    const invokeContexts =
      obj.invokeContexts === undefined ? undefined : normalizeInvokeContexts(obj.invokeContexts)

    let prompt: string | undefined
    if (obj.prompt !== undefined) {
      if (typeof obj.prompt !== 'string') throw new Error('decision.prompt must be a string')
      prompt = obj.prompt
    }

    const flushStagedContext =
      obj.flushStagedContext === undefined ? true : Boolean(obj.flushStagedContext)

    let nextRunAfterMs: number | undefined
    if (obj.nextRunAfterMs !== undefined) {
      if (
        typeof obj.nextRunAfterMs !== 'number' ||
        !Number.isFinite(obj.nextRunAfterMs) ||
        obj.nextRunAfterMs < 0
      ) {
        throw new Error('decision.nextRunAfterMs must be a non-negative finite number')
      }
      nextRunAfterMs = obj.nextRunAfterMs
    }

    const deactivate = obj.deactivate === true

    return {
      ok: true,
      decision: {
        action: rawAction as WakeupAction,
        flushStagedContext,
        deactivate,
        ...(nextState === undefined ? {} : { nextState }),
        ...(context === undefined ? {} : { context }),
        ...(invokeContexts === undefined ? {} : { invokeContexts }),
        ...(prompt === undefined ? {} : { prompt }),
        ...(nextRunAfterMs === undefined ? {} : { nextRunAfterMs }),
      },
      ...(stderrPreview === undefined ? {} : { stderrPreview }),
    }
  } catch (error: unknown) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      ...(stderrPreview === undefined ? {} : { stderrPreview }),
    }
  }
}

/**
 * Parse a Context Provider script's stdout.
 * Accepts JSON (string, `{ title?, content }`, `{ context }`, or array of blocks)
 * OR plain raw text so any CLI/shell script can serve as a reusable context provider.
 */
export function parseContextProviderOutput(
  stdout: string,
  exitCode: number | null,
  stderr: string,
  fallbackTitle?: string,
):
  | { readonly ok: true; readonly blocks: readonly ContextBlock[] }
  | {
      readonly ok: false
      readonly error: string
      readonly stderrPreview?: string
    } {
  const stderrPreview = truncateStderr(stderr)
  if (exitCode !== 0) {
    return {
      ok: false,
      error: `Context script exited with code ${exitCode ?? 'null'}`,
      ...(stderrPreview === undefined ? {} : { stderrPreview }),
    }
  }

  const trimmed = stdout.trim()
  if (trimmed.length === 0) {
    return { ok: true, blocks: [] }
  }

  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (typeof parsed === 'string') {
      return {
        ok: true,
        blocks:
          parsed.length === 0
            ? []
            : [{ ...(fallbackTitle ? { title: fallbackTitle } : {}), content: parsed }],
      }
    }
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>
      if (record.context !== undefined) {
        const blocks = normalizeContextBlocks(record.context)
        return {
          ok: true,
          blocks: blocks.map((b) =>
            b.title === undefined && fallbackTitle !== undefined
              ? { title: fallbackTitle, content: b.content }
              : b,
          ),
        }
      }
      if (typeof record.content === 'string') {
        const title = typeof record.title === 'string' ? record.title : fallbackTitle
        return {
          ok: true,
          blocks: [{ ...(title ? { title } : {}), content: record.content }],
        }
      }
    }
    if (Array.isArray(parsed)) {
      const blocks = normalizeContextBlocks(parsed)
      return {
        ok: true,
        blocks: blocks.map((b) =>
          b.title === undefined && fallbackTitle !== undefined
            ? { title: fallbackTitle, content: b.content }
            : b,
        ),
      }
    }
    // Arbitrary JSON value -> pretty-print as context block
    return {
      ok: true,
      blocks: [
        {
          ...(fallbackTitle ? { title: fallbackTitle } : {}),
          content: JSON.stringify(parsed, null, 2),
        },
      ],
    }
  } catch {
    // Plain text output from any shell/CLI script is first-class context
    return {
      ok: true,
      blocks: [{ ...(fallbackTitle ? { title: fallbackTitle } : {}), content: trimmed }],
    }
  }
}
