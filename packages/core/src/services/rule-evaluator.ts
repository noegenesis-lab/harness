import { evaluateBuiltinTrigger } from '../domain/builtin-triggers.js'
import { parseContextProviderOutput, parseScriptDecision } from '../domain/decision.js'
import {
  type ContextBlock,
  type ContextEvent,
  DEFAULT_MAX_STDOUT_BYTES,
  DEFAULT_TIMEOUT_MS,
  type RuleRecord,
  type ScriptRef,
  type ScriptSource,
  type TriggerKind,
  type WakeupPluginConfig,
  type WakeupScriptDecision,
  type WakeupScriptInput,
} from '../domain/types.js'
import type { ScriptRunner } from './ports.js'
import type { ScriptRegistry } from './script-registry.js'

export type TriggerEvaluationResult =
  | {
      readonly ok: true
      readonly decision: WakeupScriptDecision
      readonly stderrPreview?: string
      readonly durationMs: number
    }
  | {
      readonly ok: false
      readonly error: string
      readonly stderrPreview?: string
      readonly durationMs: number
    }

/**
 * Cohesive internal evaluator responsible for building script inputs, executing trigger
 * scripts / built-in evaluators, and materializing lazy context providers.
 */
export class RuleEvaluator {
  constructor(
    private readonly scripts: ScriptRegistry,
    private readonly runner: ScriptRunner,
    private readonly config: WakeupPluginConfig,
  ) {}

  buildScriptInput(options: {
    readonly rule: RuleRecord
    readonly nowIso: string
    readonly triggerKind: TriggerKind
    readonly stagedContextCount: number
    readonly incomingEvents?: readonly ContextEvent[]
    readonly overrideParams?: Readonly<Record<string, unknown>>
    readonly overrideState?: Readonly<Record<string, unknown>>
  }): WakeupScriptInput {
    return {
      ruleId: options.rule.id,
      ruleName: options.rule.name,
      sessionId: options.rule.target.kind === 'session' ? options.rule.target.sessionId : null,
      now: options.nowIso,
      triggerKind: options.triggerKind,
      params: options.overrideParams ?? options.rule.trigger.params ?? {},
      state: options.overrideState ?? options.rule.state,
      stagedContextCount: options.stagedContextCount,
      ...(options.incomingEvents === undefined ? {} : { incomingEvents: options.incomingEvents }),
    }
  }

  async evaluateTrigger(
    rule: RuleRecord,
    input: WakeupScriptInput,
    signal?: AbortSignal,
  ): Promise<TriggerEvaluationResult> {
    if (rule.trigger.ref.kind === 'builtin') {
      const startMs = Date.now()
      try {
        const decision = evaluateBuiltinTrigger(rule.trigger.ref.builtin, input)
        return { ok: true, decision, durationMs: Date.now() - startMs }
      } catch (error: unknown) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
          durationMs: Date.now() - startMs,
        }
      }
    }

    let source: ScriptSource
    try {
      source = this.scripts.resolveScriptRef(rule.trigger.ref)
    } catch (error: unknown) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        durationMs: 0,
      }
    }

    const runStartMs = Date.now()
    let exec: Awaited<ReturnType<RuleEvaluator['runScript']>>
    try {
      exec = await this.runScript(source, input, rule.limits?.timeoutMs, signal)
    } catch (error: unknown) {
      return {
        ok: false,
        error: `Script runner error: ${error instanceof Error ? error.message : String(error)}`,
        durationMs: Date.now() - runStartMs,
      }
    }
    if (exec.timedOut) {
      const timeoutMs = rule.limits?.timeoutMs ?? this.config.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS
      const stderrPreview = exec.stderr.trim() || undefined
      return {
        ok: false,
        error: `Script timed out after ${timeoutMs}ms`,
        ...(stderrPreview === undefined ? {} : { stderrPreview }),
        durationMs: exec.durationMs,
      }
    }

    const parsed = parseScriptDecision(exec.stdout, exec.exitCode, exec.stderr)
    if (!parsed.ok) {
      return {
        ok: false,
        error: parsed.error,
        ...(parsed.stderrPreview === undefined ? {} : { stderrPreview: parsed.stderrPreview }),
        durationMs: exec.durationMs,
      }
    }

    return {
      ok: true,
      decision: parsed.decision,
      ...(parsed.stderrPreview === undefined ? {} : { stderrPreview: parsed.stderrPreview }),
      durationMs: exec.durationMs,
    }
  }

  async materializeContexts(
    rule: RuleRecord,
    decision: WakeupScriptDecision,
    baseInput: WakeupScriptInput,
    signal?: AbortSignal,
  ): Promise<{ blocks: ContextBlock[]; errors: string[] }> {
    const blocks: ContextBlock[] = [...(decision.context ?? [])]
    const errors: string[] = []

    const invocations: Array<{
      ref: ScriptRef
      title?: string
      params?: Readonly<Record<string, unknown>>
    }> = []

    for (const provider of rule.contextProviders ?? []) {
      invocations.push({
        ref: provider.ref,
        ...(provider.title === undefined ? {} : { title: provider.title }),
        ...(provider.params === undefined ? {} : { params: provider.params }),
      })
    }

    for (const dyn of decision.invokeContexts ?? []) {
      const ref = this.scripts.normalizeDynamicContextRef(dyn)
      invocations.push({
        ref,
        ...(dyn.title === undefined ? {} : { title: dyn.title }),
        ...(dyn.params === undefined ? {} : { params: dyn.params }),
      })
    }

    for (const item of invocations) {
      try {
        const source = this.scripts.resolveScriptRef(item.ref)
        const ctxInput: WakeupScriptInput = {
          ...baseInput,
          params: { ...baseInput.params, ...(item.params ?? {}) },
          ...(decision.nextState === undefined ? {} : { state: decision.nextState }),
        }
        const exec = await this.runScript(source, ctxInput, rule.limits?.timeoutMs, signal)
        if (exec.timedOut) {
          errors.push('Context provider timed out')
          continue
        }
        const parsed = parseContextProviderOutput(
          exec.stdout,
          exec.exitCode,
          exec.stderr,
          item.title,
        )
        if (!parsed.ok) {
          errors.push(parsed.error)
          continue
        }
        blocks.push(...parsed.blocks)
      } catch (error: unknown) {
        errors.push(error instanceof Error ? error.message : String(error))
      }
    }

    return { blocks, errors }
  }

  private runScript(
    source: ScriptSource,
    input: WakeupScriptInput,
    ruleTimeoutMs?: number,
    signal?: AbortSignal,
  ) {
    const timeoutMs = ruleTimeoutMs ?? this.config.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS
    const maxStdoutBytes = this.config.maxStdoutBytes ?? DEFAULT_MAX_STDOUT_BYTES
    return this.runner.run({
      source,
      stdinJson: JSON.stringify(input),
      timeoutMs,
      maxStdoutBytes,
      ...(signal === undefined ? {} : { signal }),
    })
  }
}
