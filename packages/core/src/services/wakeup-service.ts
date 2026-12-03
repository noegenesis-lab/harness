import { randomUUID } from 'node:crypto'
import { isAbsolute, join, resolve } from 'node:path'
import { evaluateBuiltinTrigger } from '../domain/builtin-triggers.js'
import { composeWakeupMessage } from '../domain/context-composer.js'
import { parseContextProviderOutput, parseScriptDecision } from '../domain/decision.js'
import {
  checkPreEvaluationGuards,
  checkWakeupActionGuards,
  pruneWakeupTimestamps,
  shouldPauseOnError,
} from '../domain/guards.js'
import { matchesEventSource } from '../domain/matching.js'
import { computeNextRunAt } from '../domain/schedule.js'
import { parseRuleDriver, parseRuleLimits } from '../domain/schema.js'
import {
  type ContextBlock,
  type ContextEvent,
  type ContextEventInput,
  type ContextProviderBinding,
  DEFAULT_MAX_STDOUT_BYTES,
  DEFAULT_TIMEOUT_MS,
  type DynamicContextInvocation,
  type RuleDriver,
  type RuleEvaluationSummary,
  type RuleLimits,
  type RuleRecord,
  type RuleTarget,
  type ScriptKind,
  type ScriptRecord,
  type ScriptRef,
  type ScriptSource,
  type StagedContextRecord,
  type StreamParseMode,
  type StreamRestartPolicy,
  type StreamSourceRecord,
  type TriggerKind,
  type WakeupPluginConfig,
  type WakeupScriptDecision,
  type WakeupScriptInput,
} from '../domain/types.js'
import {
  type Clock,
  type FileSystemPort,
  type Logger,
  noopLogger,
  type ScriptRunner,
  type SessionDispatcher,
  type StreamProcessFactory,
  systemClock,
  type WakeupRepository,
} from './ports.js'
import { StreamSourceManager, type StreamSourceStatus } from './stream-manager.js'

const MAX_TIMER_DELAY_MS = 60_000
const MAX_DEDUPE_KEYS = 2_048

export interface SaveScriptRequest {
  readonly id?: string
  readonly name: string
  readonly kind: ScriptKind
  readonly description?: string
  readonly tags?: readonly string[]
  readonly paramsHint?: string
  /** Write file content to `path` (or plugin default directory when `path` is omitted). */
  readonly content?: string
  /** Optional filename extension when saving into the default directory (default: `.mjs`). */
  readonly extension?: string
  /** Explicit file path chosen by the Agent (absolute or relative). */
  readonly path?: string
  readonly runtime?: string
  readonly cwd?: string
  /** Direct command source instead of a single script file. */
  readonly command?: readonly string[]
}

export interface PutStreamSourceRequest {
  readonly id?: string
  readonly name: string
  readonly description?: string
  readonly command: readonly string[]
  readonly cwd?: string
  readonly env?: Readonly<Record<string, string>>
  readonly parseMode?: StreamParseMode
  readonly enabled?: boolean
  readonly restartPolicy?: StreamRestartPolicy
}

export interface StreamSourceView extends StreamSourceRecord {
  readonly runtime: StreamSourceStatus
}

export interface PutRuleRequest {
  readonly id?: string
  readonly name: string
  readonly description?: string
  readonly target: RuleTarget
  readonly trigger: {
    readonly ref: ScriptRef
    readonly params?: Readonly<Record<string, unknown>>
  }
  readonly contextProviders?: readonly ContextProviderBinding[]
  readonly drivers: readonly RuleDriver[]
  readonly state?: Readonly<Record<string, unknown>>
  readonly limits?: RuleLimits
  readonly enabled?: boolean
}

export interface RuleView extends RuleRecord {
  readonly stagedContextCount: number
  readonly waitingForTurnEnd: boolean
}

export interface IngestContextEventResult {
  readonly accepted: boolean
  readonly deduplicated?: boolean
  readonly matchedRuleIds: readonly string[]
}

export interface RuleTestOptions {
  readonly incomingEvents?: readonly ContextEventInput[]
  readonly overrideParams?: Readonly<Record<string, unknown>>
  readonly overrideState?: Readonly<Record<string, unknown>>
  readonly signal?: AbortSignal
}

export interface RuleTestResult {
  readonly ok: boolean
  readonly ruleId: string
  readonly decision?: WakeupScriptDecision
  readonly contextBlocks: readonly ContextBlock[]
  readonly composedPreview?: string
  readonly contextErrors: readonly string[]
  readonly error?: string
  readonly stderrPreview?: string
  readonly durationMs: number
}

export interface WakeupServiceDeps {
  readonly repository: WakeupRepository
  readonly runner: ScriptRunner
  readonly streamFactory: StreamProcessFactory
  readonly dispatcher: SessionDispatcher
  readonly fs: FileSystemPort
  readonly config?: WakeupPluginConfig
  readonly clock?: Clock
  readonly logger?: Logger
}

interface PendingBatch {
  events: ContextEvent[]
  timer: ReturnType<typeof setTimeout>
}

function sanitizeIdFragment(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return cleaned.length > 0 ? cleaned : `item-${randomUUID().slice(0, 8)}`
}

function scopeKeyForRule(rule: RuleRecord): string {
  return rule.target.kind === 'session' ? `session:${rule.target.sessionId}` : `rule:${rule.id}`
}

/**
 * Core orchestration service for autonomous persistent script-gated wakeup.
 * Enforces the sole hard invariant: external sources only ingest context and trigger
 * rule-script evaluation; Agent followups/steers fire strictly on script decisions.
 */
export class WakeupService {
  private readonly clock: Clock
  private readonly logger: Logger
  private readonly config: WakeupPluginConfig
  private readonly streamManager: StreamSourceManager

  private scheduleTimer: ReturnType<typeof setTimeout> | undefined
  private readonly inFlightRules = new Map<string, Promise<RuleEvaluationSummary | undefined>>()
  private readonly awaitingTurnEndByRule = new Set<string>()
  private readonly deferredAfterTurnEnd = new Set<string>()
  private readonly pendingBatches = new Map<string, PendingBatch>()
  private readonly seenDedupeKeys: string[] = []
  private readonly seenDedupeSet = new Set<string>()
  private started = false
  private disposed = false

  constructor(private readonly deps: WakeupServiceDeps) {
    this.clock = deps.clock ?? systemClock
    this.logger = deps.logger ?? noopLogger
    this.config = deps.config ?? {}
    this.streamManager = new StreamSourceManager(
      deps.streamFactory,
      async (event) => {
        await this.ingestContextEvent(event)
      },
      this.clock,
      this.logger,
    )
  }

  async start(): Promise<void> {
    if (this.started || this.disposed) return
    this.started = true
    if (this.config.paused !== true) {
      for (const source of this.deps.repository.listStreamSources()) {
        if (source.enabled) {
          await this.streamManager.sync(source)
        }
      }
    }
    this.armScheduler()
  }

  async dispose(): Promise<void> {
    this.disposed = true
    if (this.scheduleTimer !== undefined) {
      clearTimeout(this.scheduleTimer)
      this.scheduleTimer = undefined
    }
    for (const batch of this.pendingBatches.values()) {
      clearTimeout(batch.timer)
    }
    this.pendingBatches.clear()
    await this.streamManager.stopAll()
    await Promise.allSettled([...this.inFlightRules.values()])
  }

  // ---- Scripts ----

  async saveScript(request: SaveScriptRequest): Promise<ScriptRecord> {
    const nowIso = new Date(this.clock.now()).toISOString()
    const id = request.id ?? sanitizeIdFragment(request.name)
    const existing = this.deps.repository.getScript(id)

    let source: ScriptSource
    if (request.command !== undefined && request.command.length > 0) {
      source = {
        kind: 'command',
        command: [...request.command],
        ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
      }
    } else {
      let targetPath: string
      if (request.path !== undefined && request.path.trim().length > 0) {
        targetPath = isAbsolute(request.path) ? request.path : resolve(request.path)
      } else if (existing?.source.kind === 'path') {
        targetPath = existing.source.path
      } else {
        const ext = request.extension?.startsWith('.')
          ? request.extension
          : `.${request.extension ?? 'mjs'}`
        targetPath = join(this.deps.fs.defaultScriptsDir(), `${id}${ext}`)
      }

      if (request.content !== undefined) {
        await this.deps.fs.writeFile(targetPath, request.content)
      }

      source = {
        kind: 'path',
        path: targetPath,
        ...(request.runtime === undefined ? {} : { runtime: request.runtime }),
        ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
      }
    }

    const record: ScriptRecord = {
      id,
      name: request.name,
      kind: request.kind,
      source,
      createdAt: existing?.createdAt ?? nowIso,
      updatedAt: nowIso,
      ...(request.description === undefined ? {} : { description: request.description }),
      ...(request.tags === undefined ? {} : { tags: [...request.tags] }),
      ...(request.paramsHint === undefined ? {} : { paramsHint: request.paramsHint }),
    }
    await this.deps.repository.putScript(record)
    return record
  }

  listScripts(): ScriptRecord[] {
    return this.deps.repository.listScripts().sort((a, b) => a.id.localeCompare(b.id))
  }

  getScript(id: string): ScriptRecord | undefined {
    return this.deps.repository.getScript(id)
  }

  async readScriptContent(id: string): Promise<{ record: ScriptRecord; content?: string }> {
    const record = this.deps.repository.getScript(id)
    if (record === undefined) {
      throw new Error(`Script "${id}" not found`)
    }
    if (record.source.kind === 'path') {
      const exists = await this.deps.fs.exists(record.source.path)
      if (!exists) {
        throw new Error(`Script file does not exist at "${record.source.path}"`)
      }
      const content = await this.deps.fs.readFile(record.source.path)
      return { record, content }
    }
    return { record }
  }

  async deleteScript(id: string): Promise<boolean> {
    return this.deps.repository.deleteScript(id)
  }

  // ---- Managed Stream Sources ----

  async putStreamSource(request: PutStreamSourceRequest): Promise<StreamSourceView> {
    if (request.command.length === 0) {
      throw new Error('Stream source command must contain at least one element')
    }
    const nowIso = new Date(this.clock.now()).toISOString()
    const id = request.id ?? sanitizeIdFragment(request.name)
    const existing = this.deps.repository.getStreamSource(id)
    const record: StreamSourceRecord = {
      id,
      name: request.name,
      command: [...request.command],
      parseMode: request.parseMode ?? existing?.parseMode ?? 'ndjson',
      enabled: request.enabled ?? existing?.enabled ?? true,
      createdAt: existing?.createdAt ?? nowIso,
      updatedAt: nowIso,
      ...(request.description === undefined ? {} : { description: request.description }),
      ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
      ...(request.env === undefined ? {} : { env: { ...request.env } }),
      ...(request.restartPolicy === undefined
        ? existing?.restartPolicy === undefined
          ? {}
          : { restartPolicy: existing.restartPolicy }
        : { restartPolicy: request.restartPolicy }),
    }
    await this.deps.repository.putStreamSource(record)
    if (this.started && this.config.paused !== true) {
      await this.streamManager.sync(record)
    }
    return { ...record, runtime: this.streamManager.getStatus(id) }
  }

  listStreamSources(): StreamSourceView[] {
    return this.deps.repository
      .listStreamSources()
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((record) => ({ ...record, runtime: this.streamManager.getStatus(record.id) }))
  }

  getStreamSource(id: string): StreamSourceView | undefined {
    const record = this.deps.repository.getStreamSource(id)
    if (record === undefined) return undefined
    return { ...record, runtime: this.streamManager.getStatus(id) }
  }

  async setStreamSourceEnabled(id: string, enabled: boolean): Promise<StreamSourceView> {
    const existing = this.deps.repository.getStreamSource(id)
    if (existing === undefined) {
      throw new Error(`Stream source "${id}" not found`)
    }
    const updated: StreamSourceRecord = {
      ...existing,
      enabled,
      updatedAt: new Date(this.clock.now()).toISOString(),
    }
    await this.deps.repository.putStreamSource(updated)
    if (this.started && this.config.paused !== true) {
      await this.streamManager.sync(updated)
    } else if (!enabled) {
      await this.streamManager.stop(id)
    }
    return { ...updated, runtime: this.streamManager.getStatus(id) }
  }

  async deleteStreamSource(id: string): Promise<boolean> {
    await this.streamManager.stop(id)
    return this.deps.repository.deleteStreamSource(id)
  }

  // ---- Rules ----

  async putRule(request: PutRuleRequest): Promise<RuleView> {
    const validatedDrivers = request.drivers.map((d, i) => parseRuleDriver(d, `drivers[${i}]`))
    const validatedLimits =
      request.limits === undefined ? undefined : parseRuleLimits(request.limits)
    const nowMs = this.clock.now()
    const nowIso = new Date(nowMs).toISOString()
    const id = request.id ?? sanitizeIdFragment(request.name)
    const existing = this.deps.repository.getRule(id)
    const status =
      request.enabled === undefined
        ? (existing?.status ?? 'active')
        : request.enabled
          ? 'active'
          : 'paused'

    const nextRunAt = status === 'active' ? computeNextRunAt(validatedDrivers, nowMs) : undefined

    const record: RuleRecord = {
      id,
      name: request.name,
      status,
      target: request.target,
      trigger: request.trigger,
      drivers: validatedDrivers,
      state: request.state ?? existing?.state ?? {},
      wakeupTimestamps: existing?.wakeupTimestamps ?? [],
      consecutiveErrors: existing?.consecutiveErrors ?? 0,
      createdAt: existing?.createdAt ?? nowIso,
      updatedAt: nowIso,
      ...(request.description === undefined ? {} : { description: request.description }),
      ...(request.contextProviders === undefined
        ? {}
        : { contextProviders: [...request.contextProviders] }),
      ...(nextRunAt === undefined ? {} : { nextRunAt }),
      ...(validatedLimits === undefined ? {} : { limits: validatedLimits }),
      ...(existing?.lastEvaluation === undefined
        ? {}
        : { lastEvaluation: existing.lastEvaluation }),
    }
    await this.deps.repository.putRule(record)
    this.armScheduler()
    return this.toRuleView(record)
  }

  listRules(): RuleView[] {
    return this.deps.repository
      .listRules()
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((rule) => this.toRuleView(rule))
  }

  getRule(id: string): RuleView | undefined {
    const rule = this.deps.repository.getRule(id)
    return rule === undefined ? undefined : this.toRuleView(rule)
  }

  async pauseRule(id: string): Promise<RuleView> {
    const existing = this.deps.repository.getRule(id)
    if (existing === undefined) throw new Error(`Rule "${id}" not found`)
    const { nextRunAt: _drop, ...rest } = existing
    const updated: RuleRecord = {
      ...rest,
      status: 'paused',
      updatedAt: new Date(this.clock.now()).toISOString(),
    }
    await this.deps.repository.putRule(updated)
    this.clearPendingBatch(id)
    this.armScheduler()
    return this.toRuleView(updated)
  }

  async resumeRule(id: string): Promise<RuleView> {
    const existing = this.deps.repository.getRule(id)
    if (existing === undefined) throw new Error(`Rule "${id}" not found`)
    const nowMs = this.clock.now()
    const nextRunAt = computeNextRunAt(existing.drivers, nowMs)
    const updated: RuleRecord = {
      ...existing,
      status: 'active',
      consecutiveErrors: 0,
      updatedAt: new Date(nowMs).toISOString(),
      ...(nextRunAt === undefined ? {} : { nextRunAt }),
    }
    await this.deps.repository.putRule(updated)
    this.armScheduler()
    return this.toRuleView(updated)
  }

  async completeRule(id: string): Promise<RuleView | undefined> {
    const existing = this.deps.repository.getRule(id)
    if (existing === undefined) return undefined
    const { nextRunAt: _drop, ...rest } = existing
    const updated: RuleRecord = {
      ...rest,
      status: 'completed',
      updatedAt: new Date(this.clock.now()).toISOString(),
    }
    await this.deps.repository.putRule(updated)
    this.clearPendingBatch(id)
    this.awaitingTurnEndByRule.delete(id)
    this.deferredAfterTurnEnd.delete(id)
    this.armScheduler()
    return this.toRuleView(updated)
  }

  async deleteRule(id: string): Promise<boolean> {
    this.clearPendingBatch(id)
    this.awaitingTurnEndByRule.delete(id)
    this.deferredAfterTurnEnd.delete(id)
    const removed = await this.deps.repository.deleteRule(id)
    this.armScheduler()
    return removed
  }

  async runRuleNow(id: string): Promise<RuleEvaluationSummary | undefined> {
    return this.evaluateRule(id, 'manual')
  }

  /**
   * Dry-run evaluation: executes the real trigger script and any lazy context scripts,
   * returning parsed decision and composed message preview without mutating persisted state
   * or dispatching any `inject` / `followup` / `steer`.
   */
  async testRule(id: string, options: RuleTestOptions = {}): Promise<RuleTestResult> {
    const rule = this.deps.repository.getRule(id)
    if (rule === undefined) {
      throw new Error(`Rule "${id}" not found`)
    }
    const nowMs = this.clock.now()
    const nowIso = new Date(nowMs).toISOString()
    const staged = this.deps.repository.listStagedContexts(scopeKeyForRule(rule))
    const incomingEvents: ContextEvent[] | undefined = options.incomingEvents?.map((ev) => ({
      source: ev.source,
      payload: ev.payload,
      occurredAt: ev.occurredAt ?? nowIso,
      ...(ev.type === undefined ? {} : { type: ev.type }),
      ...(ev.dedupeKey === undefined ? {} : { dedupeKey: ev.dedupeKey }),
    }))

    const input: WakeupScriptInput = {
      ruleId: rule.id,
      ruleName: rule.name,
      sessionId: rule.target.kind === 'session' ? rule.target.sessionId : null,
      now: nowIso,
      triggerKind: 'dry_run',
      params: options.overrideParams ?? rule.trigger.params ?? {},
      state: options.overrideState ?? rule.state,
      stagedContextCount: staged.length,
      ...(incomingEvents === undefined ? {} : { incomingEvents }),
    }

    const triggerResult = await this.evaluateTrigger(rule, input, options.signal)
    if (!triggerResult.ok) {
      return {
        ok: false,
        ruleId: rule.id,
        contextBlocks: [],
        contextErrors: [],
        error: triggerResult.error,
        ...(triggerResult.stderrPreview === undefined
          ? {}
          : { stderrPreview: triggerResult.stderrPreview }),
        durationMs: triggerResult.durationMs,
      }
    }

    const decision = triggerResult.decision
    const materialized =
      decision.action === 'noop'
        ? { blocks: [] as ContextBlock[], errors: [] as string[] }
        : await this.materializeContexts(rule, decision, input, options.signal)

    const composedPreview =
      decision.action === 'inject' || decision.action === 'followup' || decision.action === 'steer'
        ? composeWakeupMessage({
            ruleId: rule.id,
            ruleName: rule.name,
            triggerKind: 'dry_run',
            firedAt: nowIso,
            action: decision.action,
            ...(decision.prompt === undefined ? {} : { prompt: decision.prompt }),
            contextBlocks: materialized.blocks,
            stagedContexts:
              decision.action === 'inject' || !decision.flushStagedContext ? [] : staged,
          })
        : undefined

    return {
      ok: true,
      ruleId: rule.id,
      decision,
      contextBlocks: materialized.blocks,
      contextErrors: materialized.errors,
      ...(composedPreview === undefined ? {} : { composedPreview }),
      ...(triggerResult.stderrPreview === undefined
        ? {}
        : { stderrPreview: triggerResult.stderrPreview }),
      durationMs: triggerResult.durationMs,
    }
  }

  // ---- External Context Event Ingress (ONLY non-waking entry) ----

  async ingestContextEvent(input: ContextEventInput): Promise<IngestContextEventResult> {
    if (this.disposed) {
      return { accepted: false, matchedRuleIds: [] }
    }
    const event: ContextEvent = {
      source: input.source,
      payload: input.payload,
      occurredAt: input.occurredAt ?? new Date(this.clock.now()).toISOString(),
      ...(input.type === undefined ? {} : { type: input.type }),
      ...(input.dedupeKey === undefined ? {} : { dedupeKey: input.dedupeKey }),
    }

    if (event.dedupeKey !== undefined) {
      const compositeKey = `${event.source}::${event.dedupeKey}`
      if (this.seenDedupeSet.has(compositeKey)) {
        return { accepted: true, deduplicated: true, matchedRuleIds: [] }
      }
      this.rememberDedupeKey(compositeKey)
    }

    if (this.config.paused === true) {
      return { accepted: true, matchedRuleIds: [] }
    }

    const matchedRuleIds: string[] = []
    const immediateEvaluations: Promise<unknown>[] = []

    for (const rule of this.deps.repository.listRules()) {
      if (rule.status !== 'active') continue
      const matchingDrivers = rule.drivers.filter(
        (d): d is Extract<RuleDriver, { kind: 'event' }> =>
          d.kind === 'event' && matchesEventSource(d.source, event.source),
      )
      if (matchingDrivers.length === 0) continue

      matchedRuleIds.push(rule.id)
      const batchWindowMs = Math.max(...matchingDrivers.map((d) => d.batchWindowMs ?? 0))

      if (batchWindowMs > 0) {
        this.enqueueEventBatch(rule.id, event, batchWindowMs)
      } else {
        immediateEvaluations.push(this.evaluateRule(rule.id, 'event', [event]))
      }
    }

    if (immediateEvaluations.length > 0) {
      await Promise.allSettled(immediateEvaluations)
    }

    return { accepted: true, matchedRuleIds }
  }

  // ---- Session Lifecycle Hook ----

  /**
   * Release turn-end reentry locks for a session without evaluating `turn_end` or deferred rules.
   * Used by hosts (such as Antigravity's `Stop` hook when `continuationActive === true`)
   * that must avoid triggering another continuation while still clearing prior turn locks.
   */
  releaseTurnEndLocks(sessionId: string): void {
    if (this.disposed) return
    for (const rule of this.deps.repository.listRules()) {
      if (rule.target.kind !== 'session' || rule.target.sessionId !== sessionId) continue
      this.awaitingTurnEndByRule.delete(rule.id)
      this.deferredAfterTurnEnd.delete(rule.id)
    }
  }

  async onSessionTurnEnd(sessionId: string): Promise<void> {
    if (this.disposed) return
    const rules = this.deps.repository.listRules()
    const toRun: Array<{ id: string; kind: TriggerKind }> = []

    for (const rule of rules) {
      if (rule.target.kind !== 'session' || rule.target.sessionId !== sessionId) continue

      const wasWaiting = this.awaitingTurnEndByRule.delete(rule.id)
      const hadDeferred = this.deferredAfterTurnEnd.delete(rule.id)

      if (rule.status !== 'active') continue

      const hasTurnEndDriver = rule.drivers.some((d) => d.kind === 'turn_end')
      if (hasTurnEndDriver) {
        toRun.push({ id: rule.id, kind: 'turn_end' })
      } else if (wasWaiting && hadDeferred) {
        toRun.push({ id: rule.id, kind: 'timer' })
      }
    }

    await Promise.allSettled(toRun.map((item) => this.evaluateRule(item.id, item.kind)))
  }

  // ---- Internal Evaluation & Scheduling ----

  private enqueueEventBatch(ruleId: string, event: ContextEvent, windowMs: number): void {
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
          void this.evaluateRule(ruleId, 'event', current.events)
        }
      }, windowMs),
    }
    batch.timer.unref?.()
    this.pendingBatches.set(ruleId, batch)
  }

  private clearPendingBatch(ruleId: string): void {
    const batch = this.pendingBatches.get(ruleId)
    if (batch !== undefined) {
      clearTimeout(batch.timer)
      this.pendingBatches.delete(ruleId)
    }
  }

  private evaluateRule(
    ruleId: string,
    triggerKind: TriggerKind,
    incomingEvents?: readonly ContextEvent[],
  ): Promise<RuleEvaluationSummary | undefined> {
    const existingFlight = this.inFlightRules.get(ruleId)
    const runPromise = (existingFlight ?? Promise.resolve()).then(
      () => this.executeRuleEvaluation(ruleId, triggerKind, incomingEvents),
      () => this.executeRuleEvaluation(ruleId, triggerKind, incomingEvents),
    )
    const tracked = runPromise.finally(() => {
      if (this.inFlightRules.get(ruleId) === tracked) {
        this.inFlightRules.delete(ruleId)
      }
    })
    this.inFlightRules.set(ruleId, tracked)
    return tracked
  }

  private async executeRuleEvaluation(
    ruleId: string,
    triggerKind: TriggerKind,
    incomingEvents?: readonly ContextEvent[],
  ): Promise<RuleEvaluationSummary | undefined> {
    if (this.disposed) return undefined
    const rule = this.deps.repository.getRule(ruleId)
    if (rule === undefined) return undefined

    const nowMs = this.clock.now()
    const nowIso = new Date(nowMs).toISOString()
    const isManual = triggerKind === 'manual'

    const preGuard = checkPreEvaluationGuards(rule, nowMs, this.config, isManual)
    if (!preGuard.allowed) {
      if (preGuard.shouldComplete) {
        const { nextRunAt: _drop, ...rest } = rule
        await this.deps.repository.putRule({
          ...rest,
          status: 'completed',
          updatedAt: nowIso,
        })
        this.armScheduler()
      }
      return undefined
    }

    const scopeKey = scopeKeyForRule(rule)
    const staged = this.deps.repository.listStagedContexts(scopeKey)
    const input: WakeupScriptInput = {
      ruleId: rule.id,
      ruleName: rule.name,
      sessionId: rule.target.kind === 'session' ? rule.target.sessionId : null,
      now: nowIso,
      triggerKind,
      params: rule.trigger.params ?? {},
      state: rule.state,
      stagedContextCount: staged.length,
      ...(incomingEvents === undefined ? {} : { incomingEvents }),
    }

    const triggerResult = await this.evaluateTrigger(rule, input)
    if (!triggerResult.ok) {
      return this.recordEvaluationFailure(
        rule,
        triggerKind,
        nowMs,
        triggerResult.error,
        triggerResult.stderrPreview,
        triggerResult.durationMs,
      )
    }

    const decision = triggerResult.decision
    let wokeUp = false
    let suppressedReason: string | undefined
    let wakeupTimestamps = pruneWakeupTimestamps(
      rule.wakeupTimestamps,
      nowMs,
      rule.limits?.cooldownMs ?? 0,
    )

    const actionGuard = checkWakeupActionGuards(rule, decision.action, nowMs)
    if (!actionGuard.allowed) {
      suppressedReason = actionGuard.reason
    } else if (decision.action === 'stage') {
      const { blocks } = await this.materializeContexts(rule, decision, input)
      await this.stageBlocks(scopeKey, rule, blocks, nowIso)
    } else if (decision.action === 'inject') {
      const { blocks } = await this.materializeContexts(rule, decision, input)
      if (
        blocks.length > 0 ||
        (decision.prompt !== undefined && decision.prompt.trim().length > 0)
      ) {
        const text = composeWakeupMessage({
          ruleId: rule.id,
          ruleName: rule.name,
          triggerKind,
          firedAt: nowIso,
          action: 'inject',
          ...(decision.prompt === undefined ? {} : { prompt: decision.prompt }),
          contextBlocks: blocks,
          stagedContexts: [],
        })
        let delivered: { readonly delivered: boolean; readonly sessionId?: string }
        try {
          delivered = await this.deps.dispatcher.inject(rule.target, text, {
            ruleId: rule.id,
            ruleName: rule.name,
            triggerKind,
          })
        } catch (error: unknown) {
          return this.recordEvaluationFailure(
            rule,
            triggerKind,
            nowMs,
            `Dispatch inject failed: ${error instanceof Error ? error.message : String(error)}`,
            triggerResult.stderrPreview,
            triggerResult.durationMs,
          )
        }
        if (!delivered.delivered) {
          // Offline / unloaded target: stage gracefully without waking it
          await this.stageBlocks(
            scopeKey,
            rule,
            blocks.length > 0
              ? blocks
              : [{ title: 'Deferred inject', content: decision.prompt ?? '' }],
            nowIso,
          )
        }
      }
    } else if (decision.action === 'followup' || decision.action === 'steer') {
      if (
        decision.action === 'followup' &&
        rule.target.kind === 'session' &&
        this.awaitingTurnEndByRule.has(rule.id)
      ) {
        this.deferredAfterTurnEnd.add(rule.id)
        suppressedReason = 'awaiting_turn_end'
      } else {
        const { blocks } = await this.materializeContexts(rule, decision, input)
        const stagedToConsume = decision.flushStagedContext ? staged : []
        const text = composeWakeupMessage({
          ruleId: rule.id,
          ruleName: rule.name,
          triggerKind,
          firedAt: nowIso,
          action: decision.action,
          ...(decision.prompt === undefined ? {} : { prompt: decision.prompt }),
          contextBlocks: blocks,
          stagedContexts: stagedToConsume,
        })
        try {
          await this.deps.dispatcher.wakeup(rule.target, decision.action, text, {
            ruleId: rule.id,
            ruleName: rule.name,
            triggerKind,
          })
        } catch (error: unknown) {
          return this.recordEvaluationFailure(
            rule,
            triggerKind,
            nowMs,
            `Dispatch ${decision.action} failed: ${error instanceof Error ? error.message : String(error)}`,
            triggerResult.stderrPreview,
            triggerResult.durationMs,
          )
        }
        wokeUp = true
        wakeupTimestamps = [...wakeupTimestamps, nowIso]
        if (rule.target.kind === 'session' && decision.action === 'followup') {
          this.awaitingTurnEndByRule.add(rule.id)
        }
        if (stagedToConsume.length > 0) {
          await this.deps.repository.deleteStagedContexts(stagedToConsume.map((s) => s.id))
        }
      }
    }

    const summary: RuleEvaluationSummary = {
      evaluatedAt: nowIso,
      triggerKind,
      ok: true,
      action: decision.action,
      wokeUp,
      durationMs: triggerResult.durationMs,
      ...(suppressedReason === undefined ? {} : { suppressedReason }),
      ...(triggerResult.stderrPreview === undefined
        ? {}
        : { stderrPreview: triggerResult.stderrPreview }),
    }

    // Do not advance persisted state when a waking decision was suppressed (not delivered).
    const nextState =
      suppressedReason === undefined ? (decision.nextState ?? rule.state) : rule.state
    const nextStatus =
      decision.deactivate && suppressedReason === undefined ? 'completed' : rule.status
    const nextRunAt =
      nextStatus === 'active'
        ? computeNextRunAt(rule.drivers, nowMs, decision.nextRunAfterMs)
        : undefined

    const { nextRunAt: _oldNext, ...rest } = rule
    const updated: RuleRecord = {
      ...rest,
      status: nextStatus,
      state: nextState,
      wakeupTimestamps,
      consecutiveErrors: 0,
      lastEvaluation: summary,
      updatedAt: nowIso,
      ...(nextRunAt === undefined ? {} : { nextRunAt }),
    }
    await this.deps.repository.putRule(updated)
    this.armScheduler()
    return summary
  }

  private async recordEvaluationFailure(
    rule: RuleRecord,
    triggerKind: TriggerKind,
    nowMs: number,
    error: string,
    stderrPreview: string | undefined,
    durationMs: number,
  ): Promise<RuleEvaluationSummary> {
    const nowIso = new Date(nowMs).toISOString()
    const nextErrors = rule.consecutiveErrors + 1
    const pause = shouldPauseOnError(rule, nextErrors)
    const summary: RuleEvaluationSummary = {
      evaluatedAt: nowIso,
      triggerKind,
      ok: false,
      wokeUp: false,
      error,
      durationMs,
      ...(stderrPreview === undefined ? {} : { stderrPreview }),
    }
    const nextStatus = pause ? 'paused' : rule.status
    const nextRunAt = nextStatus === 'active' ? computeNextRunAt(rule.drivers, nowMs) : undefined
    const { nextRunAt: _oldNext, ...rest } = rule
    await this.deps.repository.putRule({
      ...rest,
      status: nextStatus,
      consecutiveErrors: nextErrors,
      lastEvaluation: summary,
      updatedAt: nowIso,
      ...(nextRunAt === undefined ? {} : { nextRunAt }),
    })
    this.armScheduler()
    return summary
  }

  private async stageBlocks(
    scopeKey: string,
    rule: RuleRecord,
    blocks: readonly ContextBlock[],
    createdAt: string,
  ): Promise<void> {
    for (const block of blocks) {
      if (block.content.trim().length === 0) continue
      const record: StagedContextRecord = {
        id: randomUUID(),
        scopeKey,
        ruleId: rule.id,
        ruleName: rule.name,
        content: block.content,
        createdAt,
        ...(block.title === undefined ? {} : { title: block.title }),
      }
      await this.deps.repository.putStagedContext(record)
    }
  }

  private async materializeContexts(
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
      const ref = this.normalizeDynamicContextRef(dyn)
      invocations.push({
        ref,
        ...(dyn.title === undefined ? {} : { title: dyn.title }),
        ...(dyn.params === undefined ? {} : { params: dyn.params }),
      })
    }

    for (const item of invocations) {
      try {
        const source = this.resolveScriptRef(item.ref)
        const ctxInput: WakeupScriptInput = {
          ...baseInput,
          params: { ...baseInput.params, ...(item.params ?? {}) },
          ...(decision.nextState === undefined ? {} : { state: decision.nextState }),
        }
        const exec = await this.runScript(source, ctxInput, rule.limits?.timeoutMs, signal)
        if (exec.timedOut) {
          errors.push(`Context provider timed out`)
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

  private normalizeDynamicContextRef(inv: DynamicContextInvocation): ScriptRef {
    if (typeof inv.script !== 'string') return inv.script
    if (this.deps.repository.getScript(inv.script) !== undefined) {
      return { kind: 'id', id: inv.script }
    }
    return { kind: 'path', path: inv.script }
  }

  private async evaluateTrigger(
    rule: RuleRecord,
    input: WakeupScriptInput,
    signal?: AbortSignal,
  ): Promise<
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
  > {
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
      source = this.resolveScriptRef(rule.trigger.ref)
    } catch (error: unknown) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        durationMs: 0,
      }
    }

    const exec = await this.runScript(source, input, rule.limits?.timeoutMs, signal)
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

  private resolveScriptRef(ref: ScriptRef): ScriptSource {
    if (ref.kind === 'id') {
      const script = this.deps.repository.getScript(ref.id)
      if (script === undefined) {
        throw new Error(`Referenced script "${ref.id}" not found in registry`)
      }
      return script.source
    }
    if (ref.kind === 'builtin') {
      throw new Error(`Built-in trigger "${ref.builtin}" cannot be used as a script source`)
    }
    return ref
  }

  private async runScript(
    source: ScriptSource,
    input: WakeupScriptInput,
    ruleTimeoutMs?: number,
    signal?: AbortSignal,
  ) {
    const timeoutMs = ruleTimeoutMs ?? this.config.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS
    const maxStdoutBytes = this.config.maxStdoutBytes ?? DEFAULT_MAX_STDOUT_BYTES
    return this.deps.runner.run({
      source,
      stdinJson: JSON.stringify(input),
      timeoutMs,
      maxStdoutBytes,
      ...(signal === undefined ? {} : { signal }),
    })
  }

  private armScheduler(): void {
    if (!this.started || this.disposed) return
    if (this.scheduleTimer !== undefined) {
      clearTimeout(this.scheduleTimer)
      this.scheduleTimer = undefined
    }
    if (this.config.paused === true) return

    const nowMs = this.clock.now()
    let earliestMs: number | undefined
    for (const rule of this.deps.repository.listRules()) {
      if (rule.status !== 'active' || rule.nextRunAt === undefined) continue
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
      void this.tickDueRules()
    }, delayMs)
    this.scheduleTimer.unref?.()
  }

  async tickDueRules(): Promise<void> {
    if (this.disposed || this.config.paused === true) return
    const nowMs = this.clock.now()
    const dueIds: string[] = []

    for (const rule of this.deps.repository.listRules()) {
      if (rule.status !== 'active' || rule.nextRunAt === undefined) continue
      const ts = Date.parse(rule.nextRunAt)
      if (Number.isFinite(ts) && ts <= nowMs) {
        dueIds.push(rule.id)
      }
    }

    if (dueIds.length > 0) {
      await Promise.allSettled(dueIds.map((id) => this.evaluateRule(id, 'timer')))
    }
    this.armScheduler()
  }

  private rememberDedupeKey(key: string): void {
    this.seenDedupeSet.add(key)
    this.seenDedupeKeys.push(key)
    if (this.seenDedupeKeys.length > MAX_DEDUPE_KEYS) {
      const oldest = this.seenDedupeKeys.shift()
      if (oldest !== undefined) this.seenDedupeSet.delete(oldest)
    }
  }

  private toRuleView(rule: RuleRecord): RuleView {
    const stagedCount = this.deps.repository.listStagedContexts(scopeKeyForRule(rule)).length
    return {
      ...rule,
      stagedContextCount: stagedCount,
      waitingForTurnEnd: this.awaitingTurnEndByRule.has(rule.id),
    }
  }
}
