import { randomUUID } from 'node:crypto'
import { composeWakeupMessage } from '../domain/context-composer.js'
import {
  checkPreEvaluationGuards,
  checkWakeupActionGuards,
  pruneWakeupTimestamps,
} from '../domain/guards.js'
import { matchesEventSource } from '../domain/matching.js'
import {
  buildFailureRuleTransition,
  buildSuccessRuleTransition,
} from '../domain/rule-transitions.js'
import { computeNextRunAt } from '../domain/schedule.js'
import { parseRuleDriver, parseRuleLimits } from '../domain/schema.js'
import type {
  ContextBlock,
  ContextEvent,
  ContextEventInput,
  ContextProviderBinding,
  RuleDriver,
  RuleEvaluationSummary,
  RuleLimits,
  RuleRecord,
  RuleStatus,
  RuleTarget,
  ScriptRecord,
  ScriptRef,
  StagedContextRecord,
  StreamParseMode,
  StreamRestartPolicy,
  StreamSourceRecord,
  TriggerKind,
  WakeupAction,
  WakeupPluginConfig,
  WakeupScriptDecision,
} from '../domain/types.js'
import { KeyedQueue } from './keyed-queue.js'
import {
  type Clock,
  type DelegationTargetDispatcher,
  type FileSystemPort,
  type Logger,
  noopLogger,
  type ScriptRunner,
  type SessionDispatcher,
  type StreamProcessFactory,
  systemClock,
  type WakeupStateRepository,
} from './ports.js'
import { RuleEvaluator } from './rule-evaluator.js'
import { RuleScheduler } from './rule-scheduler.js'
import { type SaveScriptRequest, ScriptRegistry, sanitizeIdFragment } from './script-registry.js'
import { StreamSourceManager, type StreamSourceStatus } from './stream-manager.js'

export type { SaveScriptRequest } from './script-registry.js'

const DEFAULT_MAX_DEFERRED_EVENTS = 256
const VALID_STREAM_PARSE_MODES = new Set<StreamParseMode>(['ndjson', 'line'])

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

export interface RuleCompactEvaluation {
  readonly evaluatedAt: string
  readonly ok: boolean
  readonly action?: WakeupAction
  readonly wokeUp: boolean
  readonly suppressedReason?: string
  readonly error?: string
}

export interface RuleSummary {
  readonly id: string
  readonly name: string
  readonly status: RuleStatus
  readonly target: RuleTarget
  readonly driverKinds: readonly RuleDriver['kind'][]
  readonly stagedContextCount: number
  readonly waitingForTurnEnd: boolean
  readonly updatedAt: string
  readonly nextRunAt?: string
  readonly lastEvaluation?: RuleCompactEvaluation
}

export type RuleTestDecisionSummary = Omit<WakeupScriptDecision, 'context'>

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
  readonly decision?: RuleTestDecisionSummary
  readonly contextBlocks?: readonly ContextBlock[]
  readonly contextBlockCount: number
  readonly composedPreview?: string
  readonly contextErrors: readonly string[]
  readonly error?: string
  readonly stderrPreview?: string
  readonly durationMs: number
}

export interface WakeupServiceDeps {
  readonly repository: WakeupStateRepository
  readonly runner: ScriptRunner
  readonly streamFactory: StreamProcessFactory
  readonly dispatcher: SessionDispatcher
  readonly delegationDispatcher?: DelegationTargetDispatcher
  readonly fs: FileSystemPort
  readonly config?: WakeupPluginConfig
  readonly clock?: Clock
  readonly logger?: Logger
}

interface DeferredEvaluation {
  triggerKind: 'event' | 'timer' | 'manual'
  events: ContextEvent[]
}

function scopeKeyForRule(rule: RuleRecord): string {
  if (rule.target.kind === 'session') return `session:${rule.target.sessionId}`
  if (rule.target.kind === 'delegation') return `delegation:${rule.target.delegationId}`
  return `rule:${rule.id}`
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
  private readonly scripts: ScriptRegistry
  private readonly evaluator: RuleEvaluator
  private readonly scheduler: RuleScheduler
  private readonly streamManager: StreamSourceManager

  private readonly ruleQueue = new KeyedQueue()
  private readonly ruleWriteQueue = new KeyedQueue()
  private readonly scopeDispatchQueue = new KeyedQueue()
  private readonly ruleVersions = new Map<string, number>()
  private readonly awaitingTurnEndByRule = new Set<string>()
  private readonly deferredAfterTurnEnd = new Map<string, DeferredEvaluation>()
  private delegationDispatcher: DelegationTargetDispatcher | undefined
  private started = false
  private disposed = false

  constructor(private readonly deps: WakeupServiceDeps) {
    this.clock = deps.clock ?? systemClock
    this.logger = deps.logger ?? noopLogger
    this.config = deps.config ?? {}
    this.delegationDispatcher = deps.delegationDispatcher
    this.scripts = new ScriptRegistry(deps.repository, deps.fs, this.clock)
    this.evaluator = new RuleEvaluator(this.scripts, deps.runner, this.config)
    this.scheduler = new RuleScheduler(
      deps.repository,
      this.clock,
      this.config,
      {
        onTimerRuleDue: (ruleId) => this.evaluateRule(ruleId, 'timer'),
        onEventBatchReady: (ruleId, events) => this.evaluateRule(ruleId, 'event', events),
      },
      this.logger,
    )
    this.streamManager = new StreamSourceManager(
      deps.streamFactory,
      async (event) => {
        await this.ingestContextEvent(event)
      },
      this.clock,
      this.logger,
    )
  }

  setDelegationDispatcher(dispatcher: DelegationTargetDispatcher | undefined): void {
    this.delegationDispatcher = dispatcher
  }

  getDelegationDispatcher(): DelegationTargetDispatcher | undefined {
    return this.delegationDispatcher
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
    this.scheduler.start()
  }

  async dispose(): Promise<void> {
    this.disposed = true
    this.scheduler.dispose()
    this.deferredAfterTurnEnd.clear()
    await this.streamManager.stopAll()
    await this.ruleQueue.drainAll()
    await this.scopeDispatchQueue.drainAll()
    await this.ruleWriteQueue.drainAll()
  }

  // ---- Scripts ----

  saveScript(request: SaveScriptRequest): Promise<ScriptRecord> {
    return this.scripts.saveScript(request)
  }

  listScripts(): ScriptRecord[] {
    return this.scripts.listScripts()
  }

  getScript(id: string): ScriptRecord | undefined {
    return this.scripts.getScript(id)
  }

  readScriptContent(id: string): Promise<{ record: ScriptRecord; content?: string }> {
    return this.scripts.readScriptContent(id)
  }

  deleteScript(id: string): Promise<boolean> {
    return this.scripts.deleteScript(id)
  }

  // ---- Managed Stream Sources ----

  async putStreamSource(request: PutStreamSourceRequest): Promise<StreamSourceView> {
    if (request.command.length === 0 || request.command[0]?.trim().length === 0) {
      throw new Error('Stream source command must start with a non-empty executable')
    }
    if (request.parseMode !== undefined && !VALID_STREAM_PARSE_MODES.has(request.parseMode)) {
      throw new Error("Stream source parseMode must be 'ndjson' or 'line'")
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
    const id = request.id ?? sanitizeIdFragment(request.name)
    // Synchronously invalidate any in-flight/queued evaluations, batches, and deferred work
    // so replacing a rule can never leak old session payloads or overwrite the new definition.
    this.bumpRuleVersion(id)
    this.clearRuleRuntimeState(id)

    return this.ruleWriteQueue.enqueue(id, async () => {
      const nowMs = this.clock.now()
      const nowIso = new Date(nowMs).toISOString()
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
      this.scheduler.arm()
      return this.toRuleView(record)
    })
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
    this.bumpRuleVersion(id)
    this.clearRuleRuntimeState(id)
    return this.ruleWriteQueue.enqueue(id, async () => {
      const existing = this.deps.repository.getRule(id)
      if (existing === undefined) throw new Error(`Rule "${id}" not found`)
      const { nextRunAt: _drop, ...rest } = existing
      const updated: RuleRecord = {
        ...rest,
        status: 'paused',
        updatedAt: new Date(this.clock.now()).toISOString(),
      }
      await this.deps.repository.putRule(updated)
      this.scheduler.arm()
      return this.toRuleView(updated)
    })
  }

  async resumeRule(id: string): Promise<RuleView> {
    this.bumpRuleVersion(id)
    return this.ruleWriteQueue.enqueue(id, async () => {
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
      this.scheduler.arm()
      return this.toRuleView(updated)
    })
  }

  async completeRule(id: string): Promise<RuleView | undefined> {
    this.bumpRuleVersion(id)
    this.clearRuleRuntimeState(id)
    return this.ruleWriteQueue.enqueue(id, async () => {
      const existing = this.deps.repository.getRule(id)
      if (existing === undefined) return undefined
      const { nextRunAt: _drop, ...rest } = existing
      const updated: RuleRecord = {
        ...rest,
        status: 'completed',
        updatedAt: new Date(this.clock.now()).toISOString(),
      }
      await this.deps.repository.putRule(updated)
      this.scheduler.arm()
      return this.toRuleView(updated)
    })
  }

  async deleteRule(id: string): Promise<boolean> {
    this.bumpRuleVersion(id)
    this.clearRuleRuntimeState(id)
    return this.ruleWriteQueue.enqueue(id, async () => {
      const removed = await this.deps.repository.deleteRule(id)
      this.scheduler.arm()
      return removed
    })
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
    const nowIso = new Date(this.clock.now()).toISOString()
    const staged = this.deps.repository.listStagedContexts(scopeKeyForRule(rule))
    const incomingEvents: ContextEvent[] | undefined = options.incomingEvents?.map((ev) => ({
      source: ev.source,
      payload: ev.payload,
      occurredAt: ev.occurredAt ?? nowIso,
      ...(ev.type === undefined ? {} : { type: ev.type }),
      ...(ev.dedupeKey === undefined ? {} : { dedupeKey: ev.dedupeKey }),
    }))

    const input = this.evaluator.buildScriptInput({
      rule,
      nowIso,
      triggerKind: 'dry_run',
      stagedContextCount: staged.length,
      ...(incomingEvents === undefined ? {} : { incomingEvents }),
      ...(options.overrideParams === undefined ? {} : { overrideParams: options.overrideParams }),
      ...(options.overrideState === undefined ? {} : { overrideState: options.overrideState }),
    })

    const triggerResult = await this.evaluator.evaluateTrigger(rule, input, options.signal)
    if (!triggerResult.ok) {
      return {
        ok: false,
        ruleId: rule.id,
        contextBlockCount: 0,
        contextErrors: [],
        error: triggerResult.error,
        ...(triggerResult.stderrPreview === undefined
          ? {}
          : { stderrPreview: triggerResult.stderrPreview }),
        durationMs: triggerResult.durationMs,
      }
    }

    const decision = triggerResult.decision
    const { context: _omittedContext, ...decisionSummary } = decision
    const materialized =
      decision.action === 'noop'
        ? { blocks: [] as ContextBlock[], errors: [] as string[] }
        : await this.evaluator.materializeContexts(rule, decision, input, options.signal)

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

    const includeContextBlocks = composedPreview === undefined && decision.action !== 'noop'

    return {
      ok: true,
      ruleId: rule.id,
      decision: decisionSummary,
      contextBlockCount: materialized.blocks.length,
      ...(includeContextBlocks ? { contextBlocks: materialized.blocks } : {}),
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

    if (
      event.dedupeKey !== undefined &&
      this.scheduler.isDuplicate(event.source, event.dedupeKey)
    ) {
      return { accepted: true, deduplicated: true, matchedRuleIds: [] }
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
        this.scheduler.enqueueEventBatch(rule.id, event, batchWindowMs)
      } else {
        immediateEvaluations.push(this.evaluateRule(rule.id, 'event', [event]))
      }
    }

    if (immediateEvaluations.length > 0) {
      await Promise.allSettled(immediateEvaluations)
    }

    return { accepted: true, matchedRuleIds }
  }

  // ---- Session Lifecycle Hooks ----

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
    const toRun: Array<{
      id: string
      kind: TriggerKind
      events?: readonly ContextEvent[]
      skipDueCheck?: boolean
    }> = []

    for (const rule of rules) {
      if (rule.target.kind !== 'session' || rule.target.sessionId !== sessionId) continue

      const wasWaiting = this.awaitingTurnEndByRule.delete(rule.id)
      const deferred = this.deferredAfterTurnEnd.get(rule.id)
      this.deferredAfterTurnEnd.delete(rule.id)

      if (rule.status !== 'active') continue

      const hasTurnEndDriver = rule.drivers.some((d) => d.kind === 'turn_end')
      if (wasWaiting && deferred !== undefined && deferred.events.length > 0) {
        toRun.push({ id: rule.id, kind: 'event', events: deferred.events })
      } else if (hasTurnEndDriver) {
        toRun.push({ id: rule.id, kind: 'turn_end' })
      } else if (wasWaiting && deferred !== undefined) {
        toRun.push({ id: rule.id, kind: deferred.triggerKind, skipDueCheck: true })
      }
    }

    await Promise.allSettled(
      toRun.map((item) => this.evaluateRule(item.id, item.kind, item.events, item.skipDueCheck)),
    )
  }

  tickDueRules(): Promise<void> {
    return this.scheduler.tickDueRules()
  }

  // ---- Internal Evaluation & Dispatch ----

  private evaluateRule(
    ruleId: string,
    triggerKind: TriggerKind,
    incomingEvents?: readonly ContextEvent[],
    skipDueCheck = false,
  ): Promise<RuleEvaluationSummary | undefined> {
    const enqueuedVersion = this.ruleVersions.get(ruleId) ?? 0
    return this.ruleQueue.enqueue(ruleId, () =>
      this.executeRuleEvaluation(
        ruleId,
        enqueuedVersion,
        triggerKind,
        incomingEvents,
        skipDueCheck,
      ),
    )
  }

  private bumpRuleVersion(ruleId: string): void {
    this.ruleVersions.set(ruleId, (this.ruleVersions.get(ruleId) ?? 0) + 1)
  }

  private clearRuleRuntimeState(ruleId: string): void {
    this.scheduler.clearPendingBatch(ruleId)
    this.awaitingTurnEndByRule.delete(ruleId)
    this.deferredAfterTurnEnd.delete(ruleId)
  }

  private isEvaluationStale(ruleId: string, startVersion: number, isManual: boolean): boolean {
    if (this.disposed) return true
    if ((this.ruleVersions.get(ruleId) ?? 0) !== startVersion) return true
    const latest = this.deps.repository.getRule(ruleId)
    if (latest === undefined) return true
    if (!isManual && latest.status !== 'active') return true
    return false
  }

  private recordDeferredEvaluation(
    ruleId: string,
    triggerKind: TriggerKind,
    incomingEvents?: readonly ContextEvent[],
  ): void {
    const existing = this.deferredAfterTurnEnd.get(ruleId)
    const hasEvents = incomingEvents !== undefined && incomingEvents.length > 0
    const nextKind: 'event' | 'timer' | 'manual' =
      hasEvents || triggerKind === 'event' || existing?.triggerKind === 'event'
        ? 'event'
        : triggerKind === 'manual' && existing?.triggerKind !== 'timer'
          ? 'manual'
          : 'timer'
    const events = existing ? [...existing.events] : []
    const maxDeferred = Math.max(1, this.config.maxDeferredEvents ?? DEFAULT_MAX_DEFERRED_EVENTS)
    if (hasEvents) {
      events.push(...incomingEvents)
      if (events.length > maxDeferred) {
        const dropped = events.length - maxDeferred
        events.splice(0, dropped)
        this.logger.warn(
          `Rule "${ruleId}" deferred event buffer exceeded ${maxDeferred}; dropped ${dropped} oldest event(s)`,
        )
      }
    }
    this.deferredAfterTurnEnd.set(ruleId, { triggerKind: nextKind, events })
  }

  private async executeRuleEvaluation(
    ruleId: string,
    startVersion: number,
    triggerKind: TriggerKind,
    incomingEvents?: readonly ContextEvent[],
    skipDueCheck = false,
  ): Promise<RuleEvaluationSummary | undefined> {
    if (this.disposed) return undefined
    const isManual = triggerKind === 'manual'

    // Synchronize the initial rule read with any pending lifecycle write (pause/delete/put)
    // without holding ruleWriteQueue across script execution.
    const rule = await this.ruleWriteQueue.enqueue(ruleId, async () => {
      if (this.isEvaluationStale(ruleId, startVersion, isManual)) return undefined
      return this.deps.repository.getRule(ruleId)
    })
    if (rule === undefined) return undefined

    const nowMs = this.clock.now()
    const nowIso = new Date(nowMs).toISOString()

    // Revalidate event-source matching against the committed rule definition so an event
    // ingested concurrently with `putRule(A -> B)` can never leak into B's session.
    let effectiveEvents = incomingEvents
    if (triggerKind === 'event' && incomingEvents !== undefined) {
      const matched = incomingEvents.filter((ev) =>
        rule.drivers.some((d) => d.kind === 'event' && matchesEventSource(d.source, ev.source)),
      )
      if (matched.length === 0) return undefined
      effectiveEvents = matched
    }

    if (triggerKind === 'timer' && !skipDueCheck) {
      if (rule.status !== 'active' || rule.nextRunAt === undefined) return undefined
      const dueTs = Date.parse(rule.nextRunAt)
      if (!Number.isFinite(dueTs) || dueTs > nowMs) return undefined
    }

    const preGuard = checkPreEvaluationGuards(rule, nowMs, this.config, isManual)
    if (!preGuard.allowed) {
      if (preGuard.shouldComplete) {
        await this.ruleWriteQueue.enqueue(ruleId, async () => {
          if (this.isEvaluationStale(ruleId, startVersion, isManual)) return
          const { nextRunAt: _drop, ...rest } = rule
          await this.deps.repository.putRule({
            ...rest,
            status: 'completed',
            updatedAt: nowIso,
          })
          this.scheduler.arm()
        })
      }
      return undefined
    }

    const scopeKey = scopeKeyForRule(rule)
    const stagedCount = this.deps.repository.listStagedContexts(scopeKey).length
    const input = this.evaluator.buildScriptInput({
      rule,
      nowIso,
      triggerKind,
      stagedContextCount: stagedCount,
      ...(effectiveEvents === undefined ? {} : { incomingEvents: effectiveEvents }),
    })

    const triggerResult = await this.evaluator.evaluateTrigger(rule, input)
    if (this.isEvaluationStale(ruleId, startVersion, isManual)) return undefined
    if (!triggerResult.ok) {
      return this.recordEvaluationFailure(
        rule,
        startVersion,
        isManual,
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
      const { blocks } = await this.evaluator.materializeContexts(rule, decision, input)
      if (this.isEvaluationStale(ruleId, startVersion, isManual)) return undefined
      await this.stageBlocks(scopeKey, rule, blocks, nowIso)
    } else if (decision.action === 'inject') {
      const { blocks } = await this.evaluator.materializeContexts(rule, decision, input)
      if (this.isEvaluationStale(ruleId, startVersion, isManual)) return undefined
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
        const dispatchMeta = {
          ruleId: rule.id,
          ruleName: rule.name,
          triggerKind,
        }
        try {
          if (rule.target.kind === 'delegation' && this.delegationDispatcher !== undefined) {
            delivered = this.delegationDispatcher.injectDelegation
              ? await this.delegationDispatcher.injectDelegation(
                  rule.target.delegationId,
                  text,
                  dispatchMeta,
                )
              : { delivered: false }
          } else {
            delivered = await this.deps.dispatcher.inject(rule.target, text, dispatchMeta)
          }
        } catch (error: unknown) {
          return this.recordEvaluationFailure(
            rule,
            startVersion,
            isManual,
            triggerKind,
            nowMs,
            `Dispatch inject failed: ${error instanceof Error ? error.message : String(error)}`,
            triggerResult.stderrPreview,
            triggerResult.durationMs,
          )
        }
        if (!delivered.delivered) {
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
        this.recordDeferredEvaluation(rule.id, triggerKind, effectiveEvents)
        suppressedReason = 'awaiting_turn_end'
      } else {
        const { blocks } = await this.evaluator.materializeContexts(rule, decision, input)
        if (this.isEvaluationStale(ruleId, startVersion, isManual)) return undefined

        const dispatchOutcome = await this.scopeDispatchQueue.enqueue(scopeKey, async () => {
          if (this.isEvaluationStale(ruleId, startVersion, isManual)) {
            return { kind: 'stale' as const }
          }
          if (
            decision.action === 'followup' &&
            rule.target.kind === 'session' &&
            this.awaitingTurnEndByRule.has(rule.id)
          ) {
            this.recordDeferredEvaluation(rule.id, triggerKind, effectiveEvents)
            return { kind: 'suppressed' as const, reason: 'awaiting_turn_end' }
          }
          const stagedToConsume = decision.flushStagedContext
            ? this.deps.repository.listStagedContexts(scopeKey)
            : []
          const text = composeWakeupMessage({
            ruleId: rule.id,
            ruleName: rule.name,
            triggerKind,
            firedAt: nowIso,
            action: decision.action as 'followup' | 'steer',
            ...(decision.prompt === undefined ? {} : { prompt: decision.prompt }),
            contextBlocks: blocks,
            stagedContexts: stagedToConsume,
          })
          const dispatchMeta = {
            ruleId: rule.id,
            ruleName: rule.name,
            triggerKind,
          }
          try {
            if (rule.target.kind === 'delegation' && this.delegationDispatcher !== undefined) {
              await this.delegationDispatcher.wakeupDelegation(
                rule.target.delegationId,
                decision.action as 'followup' | 'steer',
                text,
                dispatchMeta,
              )
            } else {
              await this.deps.dispatcher.wakeup(
                rule.target,
                decision.action as 'followup' | 'steer',
                text,
                dispatchMeta,
              )
            }
          } catch (error: unknown) {
            return {
              kind: 'error' as const,
              message: `Dispatch ${decision.action} failed: ${error instanceof Error ? error.message : String(error)}`,
            }
          }
          if (
            rule.target.kind === 'session' &&
            decision.action === 'followup' &&
            !this.isEvaluationStale(ruleId, startVersion, isManual)
          ) {
            this.awaitingTurnEndByRule.add(rule.id)
          }
          if (stagedToConsume.length > 0) {
            await this.deps.repository.deleteStagedContexts(stagedToConsume.map((s) => s.id))
          }
          return { kind: 'dispatched' as const }
        })

        if (dispatchOutcome.kind === 'stale') return undefined
        if (dispatchOutcome.kind === 'error') {
          return this.recordEvaluationFailure(
            rule,
            startVersion,
            isManual,
            triggerKind,
            nowMs,
            dispatchOutcome.message,
            triggerResult.stderrPreview,
            triggerResult.durationMs,
          )
        }
        if (dispatchOutcome.kind === 'suppressed') {
          suppressedReason = dispatchOutcome.reason
        } else {
          wokeUp = true
          wakeupTimestamps = [...wakeupTimestamps, nowIso]
        }
      }
    }

    return this.ruleWriteQueue.enqueue(ruleId, async () => {
      if (this.isEvaluationStale(ruleId, startVersion, isManual)) return undefined
      const { summary, updated } = buildSuccessRuleTransition({
        rule,
        decision,
        triggerKind,
        nowMs,
        nowIso,
        durationMs: triggerResult.durationMs,
        wokeUp,
        wakeupTimestamps,
        ...(suppressedReason === undefined ? {} : { suppressedReason }),
        ...(triggerResult.stderrPreview === undefined
          ? {}
          : { stderrPreview: triggerResult.stderrPreview }),
      })
      await this.deps.repository.putRule(updated)
      this.scheduler.arm()
      return summary
    })
  }

  private async recordEvaluationFailure(
    rule: RuleRecord,
    startVersion: number,
    isManual: boolean,
    triggerKind: TriggerKind,
    nowMs: number,
    error: string,
    stderrPreview: string | undefined,
    durationMs: number,
  ): Promise<RuleEvaluationSummary | undefined> {
    return this.ruleWriteQueue.enqueue(rule.id, async () => {
      if (this.isEvaluationStale(rule.id, startVersion, isManual)) return undefined
      const { summary, updated } = buildFailureRuleTransition({
        rule,
        triggerKind,
        nowMs,
        error,
        durationMs,
        ...(stderrPreview === undefined ? {} : { stderrPreview }),
      })
      await this.deps.repository.putRule(updated)
      this.scheduler.arm()
      return summary
    })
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

  private toRuleView(rule: RuleRecord): RuleView {
    const stagedCount = this.deps.repository.listStagedContexts(scopeKeyForRule(rule)).length
    return {
      ...rule,
      stagedContextCount: stagedCount,
      waitingForTurnEnd: this.awaitingTurnEndByRule.has(rule.id),
    }
  }
}
