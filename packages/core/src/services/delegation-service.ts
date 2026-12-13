import { randomUUID } from 'node:crypto'
import {
  applyTurnSettlement,
  markAllOpenTurnsFailed,
  markTurnIndexFailed,
  planTurnSettlement,
  truncatePreview,
} from '../domain/delegation-turns.js'
import type {
  CustomCliProtocol,
  DelegationHarness,
  DelegationNotifyMode,
  DelegationRecord,
  DelegationSendMode,
  DelegationStatus,
  DelegationTurnRecord,
} from '../domain/types.js'
import {
  DelegationNotificationManager,
  type DelegationWakeupHost,
  groupCoordinationKey,
} from './delegation-notifications.js'
import { DelegationOutputStore, type ReadDelegationOutputResult } from './delegation-output.js'
import type {
  DelegationDriver,
  DelegationSessionHandle,
  DelegationTurnResult,
} from './delegation-ports.js'
import { KeyedQueue } from './keyed-queue.js'
import {
  type Clock,
  type DelegationRepository,
  type FileSystemPort,
  type Logger,
  noopLogger,
  systemClock,
} from './ports.js'

export type { ReadDelegationOutputResult } from './delegation-output.js'

const MAX_PROMPT_PREVIEW_CHARS = 512

export interface DelegationServiceConfig {
  /** Maximum characters stored inline in turn `outputPreview` before spilling to disk. */
  readonly maxPreviewChars?: number
  /** Optional root directory for spilled full outputs (defaults to `<scriptsDir>/../delegations`). */
  readonly outputsDir?: string
  /** Optional opt-in recursion depth cap (`undefined` = unlimited, per maximum-freedom principle). */
  readonly maxDepth?: number
  /** Optional default working directory when `spawn.cwd` is omitted. */
  readonly defaultCwd?: string
}

export interface DelegationServiceDeps {
  readonly repository: DelegationRepository
  readonly wakeupService: DelegationWakeupHost
  readonly fs: FileSystemPort
  readonly drivers: readonly DelegationDriver[]
  readonly config?: DelegationServiceConfig
  readonly clock?: Clock
  readonly logger?: Logger
}

export interface SpawnDelegationRequest {
  readonly parentSessionId: string
  readonly harness: DelegationHarness
  readonly prompt: string
  readonly name?: string
  readonly groupId?: string
  readonly cwd?: string
  readonly model?: string
  readonly extraArgs?: readonly string[]
  readonly customCommand?: readonly string[]
  readonly customProtocol?: CustomCliProtocol
  readonly notify?: DelegationNotifyMode
  readonly resumeSessionId?: string
}

export interface SpawnDelegationResult {
  readonly delegationId: string
  readonly status: DelegationStatus
  readonly harness: DelegationHarness
  readonly cwd: string
  readonly depth: number
  readonly notifyMode: DelegationNotifyMode
  readonly groupId?: string
  readonly name?: string
  readonly notifyRuleId?: string
  readonly remoteSessionId?: string
}

export interface SendDelegationRequest {
  readonly delegationId: string
  readonly message: string
  readonly mode?: DelegationSendMode
}

export interface SendDelegationResult {
  readonly delegationId: string
  readonly status: DelegationStatus
  readonly turnIndex: number
  readonly resumed: boolean
  readonly remoteSessionId?: string
}

function sanitizeFragment(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return cleaned.length > 0 ? cleaned.slice(0, 24) : 'task'
}

/**
 * Host-agnostic cross-harness multi-turn delegation orchestrator.
 *
 * Strictly honors the attention inversion invariant: all child outcomes (turn settlement,
 * failure, exit) are emitted as `ContextEvent`s into `WakeupService.ingestContextEvent()`
 * and NEVER bypass rules to call `followup()` / `steer()` directly.
 */
export class DelegationService {
  private readonly clock: Clock
  private readonly logger: Logger
  private readonly config: DelegationServiceConfig
  private readonly notifications: DelegationNotificationManager
  private readonly outputStore: DelegationOutputStore
  private readonly driverMap = new Map<DelegationHarness, DelegationDriver>()
  private readonly handles = new Map<string, DelegationSessionHandle>()
  private readonly closingIds = new Set<string>()
  private readonly mutations = new KeyedQueue()
  private started = false
  private disposed = false

  constructor(private readonly deps: DelegationServiceDeps) {
    this.clock = deps.clock ?? systemClock
    this.logger = deps.logger ?? noopLogger
    this.config = deps.config ?? {}
    this.notifications = new DelegationNotificationManager(deps.repository, deps.wakeupService)
    this.outputStore = new DelegationOutputStore(
      deps.fs,
      this.logger,
      this.config.maxPreviewChars,
      this.config.outputsDir,
    )
    for (const driver of deps.drivers) {
      this.driverMap.set(driver.harness, driver)
    }
  }

  registerDriver(driver: DelegationDriver): void {
    this.driverMap.set(driver.harness, driver)
  }

  listSupportedHarnesses(): DelegationHarness[] {
    return [...this.driverMap.keys()]
  }

  /**
   * Reconciles persisted delegations after a host restart:
   * - `starting` / `running` records whose subprocess vanished are marked `failed`
   *   and emit a `failed` ContextEvent so parent rules can react.
   * - `idle` records stay `idle` and lazily cold-resume via `remoteSessionId` on next `send()`.
   */
  async start(): Promise<void> {
    if (this.started || this.disposed) return
    this.started = true
    const nowIso = new Date(this.clock.now()).toISOString()

    for (const record of this.deps.repository.listDelegations()) {
      if (record.status !== 'starting' && record.status !== 'running') continue

      const errorMessage = 'Host restarted while delegation turn was in progress'
      const turns = markAllOpenTurnsFailed(record.turns, nowIso, errorMessage)
      const updated: DelegationRecord = {
        ...record,
        status: 'failed',
        turns,
        lastError: errorMessage,
        updatedAt: nowIso,
      }
      await this.deps.repository.putDelegation(updated)
      const event = this.notifications.buildEvent(updated, 'failed', {
        turnIndex: turns.length > 0 ? turns[turns.length - 1]?.turnIndex : undefined,
        ok: false,
        error: errorMessage,
      })
      await this.notifications.deliver(updated, event, () => this.disposed)
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    const entries = [...this.handles.entries()]
    this.handles.clear()
    await Promise.allSettled(
      entries.map(async ([id, handle]) => {
        this.closingIds.add(id)
        try {
          await handle.close()
        } catch (error: unknown) {
          this.logger.warn(
            `Failed to close delegation "${id}" on dispose: ${error instanceof Error ? error.message : String(error)}`,
          )
        } finally {
          this.closingIds.delete(id)
        }
      }),
    )
  }

  listDelegations(filter?: {
    readonly groupId?: string
    readonly status?: DelegationStatus
    readonly parentSessionId?: string
  }): DelegationRecord[] {
    return this.deps.repository.listDelegations().filter((r) => {
      if (filter?.groupId !== undefined && r.groupId !== filter.groupId) return false
      if (filter?.status !== undefined && r.status !== filter.status) return false
      if (filter?.parentSessionId !== undefined && r.parentSessionId !== filter.parentSessionId) {
        return false
      }
      return true
    })
  }

  getDelegation(id: string): DelegationRecord | undefined {
    return this.deps.repository.getDelegation(id)
  }

  async spawn(req: SpawnDelegationRequest): Promise<SpawnDelegationResult> {
    if (this.disposed) {
      throw new Error('DelegationService is disposed')
    }
    const driver = this.driverMap.get(req.harness)
    if (driver === undefined) {
      const available = [...this.driverMap.keys()].join(', ') || 'none'
      throw new Error(
        `Delegation harness "${req.harness}" is not registered (available: ${available})`,
      )
    }
    if (req.prompt.trim().length === 0) {
      throw new Error('prompt must be a non-empty string')
    }
    if (
      req.harness === 'custom' &&
      (req.customCommand === undefined || req.customCommand.length === 0)
    ) {
      throw new Error('customCommand is required when harness is "custom"')
    }

    const notifyMode: DelegationNotifyMode = req.notify ?? 'on_turn'
    if (notifyMode === 'on_group_settled' && (!req.groupId || req.groupId.trim().length === 0)) {
      throw new Error('groupId is required when notify is "on_group_settled"')
    }

    const inheritedDepth = Number.parseInt(process.env.NOEMA_DELEGATION_DEPTH ?? '0', 10)
    const depth = (Number.isFinite(inheritedDepth) && inheritedDepth >= 0 ? inheritedDepth : 0) + 1
    if (this.config.maxDepth !== undefined && depth > this.config.maxDepth) {
      throw new Error(
        `Delegation depth ${depth} exceeds configured maxDepth ${this.config.maxDepth}`,
      )
    }

    const id = `del-${sanitizeFragment(req.name ?? req.harness)}-${randomUUID().slice(0, 8)}`
    const cwd = req.cwd?.trim() || this.config.defaultCwd || process.cwd()

    // Serialize group rule binding + initial record insertion with concurrent group closures
    // while keeping driver startup outside the lock so fan-out launches remain parallel.
    const setupKey =
      req.groupId !== undefined
        ? groupCoordinationKey(req.parentSessionId, req.groupId)
        : `delegation:${id}`

    const { initialRecord, notifyRuleId, createdDedicatedRule } = await this.mutations.enqueue(
      setupKey,
      async () => {
        if (this.disposed) {
          throw new Error('DelegationService is disposed')
        }
        const nowIso = new Date(this.clock.now()).toISOString()
        const binding = await this.notifications.bindRuleForSpawn({
          delegationId: id,
          parentSessionId: req.parentSessionId,
          harness: req.harness,
          notifyMode,
          ...(req.name === undefined ? {} : { name: req.name }),
          ...(req.groupId === undefined ? {} : { groupId: req.groupId }),
        })

        const firstTurn: DelegationTurnRecord = {
          turnIndex: 1,
          sentAt: nowIso,
          promptPreview: truncatePreview(req.prompt, MAX_PROMPT_PREVIEW_CHARS).preview,
        }

        const record: DelegationRecord = {
          id,
          parentSessionId: req.parentSessionId,
          harness: req.harness,
          cwd,
          status: 'starting',
          depth,
          notifyMode,
          turns: [firstTurn],
          createdAt: nowIso,
          updatedAt: nowIso,
          ...(req.groupId === undefined ? {} : { groupId: req.groupId }),
          ...(req.name === undefined ? {} : { name: req.name }),
          ...(req.model === undefined ? {} : { model: req.model }),
          ...(req.extraArgs === undefined ? {} : { extraArgs: [...req.extraArgs] }),
          ...(req.customCommand === undefined ? {} : { customCommand: [...req.customCommand] }),
          ...(req.customProtocol === undefined ? {} : { customProtocol: req.customProtocol }),
          ...(req.resumeSessionId === undefined ? {} : { remoteSessionId: req.resumeSessionId }),
          ...(binding.notifyRuleId === undefined ? {} : { notifyRuleId: binding.notifyRuleId }),
        }
        await this.deps.repository.putDelegation(record)
        return {
          initialRecord: record,
          notifyRuleId: binding.notifyRuleId,
          createdDedicatedRule: binding.createdDedicatedRule,
        }
      },
    )

    try {
      const handle = await this.launchDriverHandle(driver, initialRecord, req.resumeSessionId)
      if (this.disposed) {
        await this.closeHandleSilently(id, handle)
        throw new Error('DelegationService is disposed')
      }

      const latest = await this.withDelegationLock(id, async () => {
        const currentAfterLaunch = this.deps.repository.getDelegation(id)
        if (
          this.disposed ||
          currentAfterLaunch === undefined ||
          currentAfterLaunch.status === 'closed' ||
          currentAfterLaunch.status === 'cancelled'
        ) {
          await this.closeHandleSilently(id, handle)
          const reason = this.disposed
            ? 'DelegationService is disposed'
            : `Delegation "${id}" was ${currentAfterLaunch?.status ?? 'removed'} during startup`
          throw new Error(reason)
        }
        this.handles.set(id, handle)

        const remoteSessionId = handle.remoteSessionId ?? currentAfterLaunch.remoteSessionId
        const runningRecord: DelegationRecord = {
          ...currentAfterLaunch,
          status: 'running',
          updatedAt: new Date(this.clock.now()).toISOString(),
          ...(remoteSessionId === undefined ? {} : { remoteSessionId }),
        }
        await this.deps.repository.putDelegation(runningRecord)
        await handle.send(req.prompt, 'prompt')
        return this.deps.repository.getDelegation(id) ?? runningRecord
      })

      return {
        delegationId: id,
        status: latest.status,
        harness: latest.harness,
        cwd: latest.cwd,
        depth: latest.depth,
        notifyMode: latest.notifyMode,
        ...(latest.groupId === undefined ? {} : { groupId: latest.groupId }),
        ...(latest.name === undefined ? {} : { name: latest.name }),
        ...(latest.notifyRuleId === undefined ? {} : { notifyRuleId: latest.notifyRuleId }),
        ...(latest.remoteSessionId === undefined
          ? {}
          : { remoteSessionId: latest.remoteSessionId }),
      }
    } catch (error: unknown) {
      const errMsg = error instanceof Error ? error.message : String(error)
      await this.withDelegationLock(id, async () => {
        const handle = this.handles.get(id)
        this.handles.delete(id)
        if (handle !== undefined) {
          await this.closeHandleSilently(id, handle)
        }
        const failIso = new Date(this.clock.now()).toISOString()
        const current = this.deps.repository.getDelegation(id) ?? initialRecord
        if (current.status !== 'closed' && current.status !== 'cancelled') {
          await this.deps.repository.putDelegation({
            ...current,
            status: 'failed',
            turns: markAllOpenTurnsFailed(current.turns, failIso, errMsg),
            lastError: errMsg,
            updatedAt: failIso,
          })
        }
      })
      if (createdDedicatedRule && notifyRuleId !== undefined) {
        await this.notifications.completeDedicatedRule(notifyRuleId)
      }
      throw error
    }
  }

  async send(req: SendDelegationRequest): Promise<SendDelegationResult> {
    if (this.disposed) {
      throw new Error('DelegationService is disposed')
    }
    if (req.message.trim().length === 0) {
      throw new Error('message must be a non-empty string')
    }

    return this.withDelegationLock(req.delegationId, async () => {
      const record = this.deps.repository.getDelegation(req.delegationId)
      if (record === undefined) {
        throw new Error(`Delegation "${req.delegationId}" not found`)
      }
      if (record.status === 'starting') {
        throw new Error(
          `Delegation "${req.delegationId}" is still starting; wait for spawn to complete before sending messages`,
        )
      }
      if (record.status === 'closed' || record.status === 'cancelled') {
        throw new Error(
          `Delegation "${req.delegationId}" is ${record.status} and cannot accept messages`,
        )
      }

      let handle = this.handles.get(record.id)
      let resumed = false

      if (handle === undefined) {
        const driver = this.driverMap.get(record.harness)
        if (driver === undefined) {
          throw new Error(`Delegation harness "${record.harness}" is not registered`)
        }
        const canColdResume =
          record.remoteSessionId !== undefined ||
          (record.harness === 'custom' && record.customProtocol === 'oneshot')
        if (!canColdResume) {
          throw new Error(
            `Delegation "${record.id}" has no active process and no remoteSessionId to resume`,
          )
        }
        handle = await this.launchDriverHandle(driver, record, record.remoteSessionId)
        const afterResume = this.deps.repository.getDelegation(record.id)
        if (
          this.disposed ||
          afterResume === undefined ||
          afterResume.status === 'closed' ||
          afterResume.status === 'cancelled'
        ) {
          await this.closeHandleSilently(record.id, handle)
          throw new Error(
            this.disposed
              ? 'DelegationService is disposed'
              : `Delegation "${record.id}" is ${afterResume?.status ?? 'removed'} and cannot accept messages`,
          )
        }
        this.handles.set(record.id, handle)
        resumed = true
      }

      const nowIso = new Date(this.clock.now()).toISOString()
      const nextTurnIndex = record.turns.length + 1
      const nextTurn: DelegationTurnRecord = {
        turnIndex: nextTurnIndex,
        sentAt: nowIso,
        promptPreview: truncatePreview(req.message, MAX_PROMPT_PREVIEW_CHARS).preview,
      }

      const latestBeforeSend = this.deps.repository.getDelegation(record.id) ?? record
      const remoteSessionId = handle.remoteSessionId ?? latestBeforeSend.remoteSessionId
      const { lastError: _dropError, ...rest } = latestBeforeSend
      const runningRecord: DelegationRecord = {
        ...rest,
        status: 'running',
        turns: [...latestBeforeSend.turns, nextTurn],
        updatedAt: nowIso,
        ...(remoteSessionId === undefined ? {} : { remoteSessionId }),
      }
      await this.deps.repository.putDelegation(runningRecord)

      const mode: DelegationSendMode =
        req.mode ?? (latestBeforeSend.status === 'running' ? 'followup' : 'prompt')

      try {
        await handle.send(req.message, mode)
      } catch (error: unknown) {
        const errMsg = error instanceof Error ? error.message : String(error)
        const failIso = new Date(this.clock.now()).toISOString()
        const current = this.deps.repository.getDelegation(record.id) ?? runningRecord
        const updatedTurns = markTurnIndexFailed(current.turns, nextTurnIndex, failIso, errMsg)
        const hasRemainingOpenTurn = updatedTurns.some((turn) => turn.settledAt === undefined)
        const nextStatus: DelegationStatus =
          current.status === 'closed' || current.status === 'cancelled'
            ? current.status
            : hasRemainingOpenTurn
              ? 'running'
              : 'idle'
        await this.deps.repository.putDelegation({
          ...current,
          status: nextStatus,
          turns: updatedTurns,
          lastError: errMsg,
          updatedAt: failIso,
        })
        throw error
      }

      const afterSend = this.deps.repository.getDelegation(record.id) ?? runningRecord
      return {
        delegationId: record.id,
        status: afterSend.status,
        turnIndex: nextTurnIndex,
        resumed,
        ...(afterSend.remoteSessionId === undefined
          ? {}
          : { remoteSessionId: afterSend.remoteSessionId }),
      }
    })
  }

  async abort(delegationId: string): Promise<DelegationRecord> {
    return this.withDelegationLock(delegationId, async () => {
      const record = this.deps.repository.getDelegation(delegationId)
      if (record === undefined) {
        throw new Error(`Delegation "${delegationId}" not found`)
      }
      const handle = this.handles.get(delegationId)
      if (handle !== undefined) {
        await handle.abort()
      }
      return this.deps.repository.getDelegation(delegationId) ?? record
    })
  }

  async close(delegationId: string, cancel = false): Promise<DelegationRecord> {
    return this.withDelegationLock(delegationId, async () => {
      const record = this.deps.repository.getDelegation(delegationId)
      if (record === undefined) {
        throw new Error(`Delegation "${delegationId}" not found`)
      }
      const handle = this.handles.get(delegationId)
      this.handles.delete(delegationId)
      if (handle !== undefined) {
        this.closingIds.add(delegationId)
        try {
          await handle.close()
        } finally {
          this.closingIds.delete(delegationId)
        }
      }

      const nowIso = new Date(this.clock.now()).toISOString()
      const finalStatus: DelegationStatus = cancel ? 'cancelled' : 'closed'
      const updated: DelegationRecord = {
        ...record,
        status: finalStatus,
        updatedAt: nowIso,
      }
      await this.deps.repository.putDelegation(updated)
      await this.notifications.completeRuleOnClose(updated)
      return updated
    })
  }

  async readOutput(delegationId: string, turnIndex?: number): Promise<ReadDelegationOutputResult> {
    const record = this.deps.repository.getDelegation(delegationId)
    if (record === undefined) {
      throw new Error(`Delegation "${delegationId}" not found`)
    }
    return this.outputStore.readOutput(record, turnIndex)
  }

  // ---- Internal Driver Lifecycle Wiring ----

  private async closeHandleSilently(
    delegationId: string,
    handle: DelegationSessionHandle,
  ): Promise<void> {
    this.closingIds.add(delegationId)
    try {
      await handle.close().catch(() => {})
    } finally {
      this.closingIds.delete(delegationId)
    }
  }

  private launchDriverHandle(
    driver: DelegationDriver,
    record: DelegationRecord,
    resumeSessionId?: string,
  ): Promise<DelegationSessionHandle> {
    return driver.spawn({
      delegationId: record.id,
      cwd: record.cwd,
      ...(record.model === undefined ? {} : { model: record.model }),
      ...(resumeSessionId === undefined ? {} : { resumeSessionId }),
      ...(record.extraArgs === undefined ? {} : { extraArgs: record.extraArgs }),
      ...(record.customCommand === undefined ? {} : { customCommand: record.customCommand }),
      ...(record.customProtocol === undefined ? {} : { customProtocol: record.customProtocol }),
      env: {
        NOEMA_DELEGATION_DEPTH: String(record.depth),
        NOEMA_DELEGATION_ID: record.id,
        NOEMA_PARENT_SESSION_ID: record.parentSessionId,
      },
      onSessionId: (remoteSessionId) => {
        void this.handleSessionIdUpdate(record.id, remoteSessionId).catch((error: unknown) => {
          this.logger.error(
            `Delegation "${record.id}" sessionId update failed: ${error instanceof Error ? error.message : String(error)}`,
          )
        })
      },
      onTurnSettled: (result) => {
        void this.handleTurnSettled(record.id, result).catch((error: unknown) => {
          this.logger.error(
            `Delegation "${record.id}" turn settlement handling failed: ${error instanceof Error ? error.message : String(error)}`,
          )
        })
      },
      onProgress: (summary) => {
        void this.handleProgress(record.id, summary).catch((error: unknown) => {
          this.logger.error(
            `Delegation "${record.id}" progress handling failed: ${error instanceof Error ? error.message : String(error)}`,
          )
        })
      },
      onExit: (code, signal, stderrTail) => {
        void this.handleProcessExit(record.id, code, signal, stderrTail).catch((error: unknown) => {
          this.logger.error(
            `Delegation "${record.id}" exit handling failed: ${error instanceof Error ? error.message : String(error)}`,
          )
        })
      },
    })
  }

  private async handleSessionIdUpdate(
    delegationId: string,
    remoteSessionId: string,
  ): Promise<void> {
    if (this.disposed || remoteSessionId.trim().length === 0) return
    await this.withDelegationLock(delegationId, async () => {
      const current = this.deps.repository.getDelegation(delegationId)
      if (current === undefined || current.remoteSessionId === remoteSessionId) return
      await this.deps.repository.putDelegation({
        ...current,
        remoteSessionId,
        updatedAt: new Date(this.clock.now()).toISOString(),
      })
    })
  }

  private async handleTurnSettled(
    delegationId: string,
    result: DelegationTurnResult,
  ): Promise<void> {
    if (this.disposed || this.closingIds.has(delegationId)) return
    const committed = await this.withDelegationLock(delegationId, async () => {
      const current = this.deps.repository.getDelegation(delegationId)
      if (current === undefined) return undefined
      if (current.status === 'closed' || current.status === 'cancelled') return undefined

      const nowIso = new Date(this.clock.now()).toISOString()
      const plan = planTurnSettlement(current.turns, result.hasQueuedTurns === true)
      const { preview, outputFilePath } = await this.outputStore.captureTurnOutput(
        delegationId,
        plan.targetTurnIndex,
        result.text,
      )
      const { turns: updatedTurns, nextStatus } = applyTurnSettlement(current.turns, plan, nowIso, {
        ok: result.ok,
        ...(result.aborted === undefined ? {} : { aborted: result.aborted }),
        outputPreview: preview,
        ...(outputFilePath === undefined ? {} : { outputFilePath }),
        ...(result.error === undefined ? {} : { error: result.error }),
      })

      const remoteSessionId = result.remoteSessionId ?? current.remoteSessionId
      const { lastError: _prevErr, ...rest } = current
      const updated: DelegationRecord = {
        ...rest,
        status: nextStatus,
        turns: updatedTurns,
        updatedAt: nowIso,
        ...(remoteSessionId === undefined ? {} : { remoteSessionId }),
        ...(result.ok || result.error === undefined ? {} : { lastError: result.error }),
      }

      await this.deps.repository.putDelegation(updated)
      const event = this.notifications.buildEvent(updated, result.ok ? 'turn_settled' : 'failed', {
        turnIndex: plan.targetTurnIndex,
        ok: result.ok,
        ...(result.aborted === undefined ? {} : { aborted: result.aborted }),
        outputPreview: preview,
        ...(outputFilePath === undefined ? {} : { outputFilePath }),
        ...(result.error === undefined ? {} : { error: result.error }),
      })
      // Enqueue delivery synchronously inside the lock so delivery order strictly matches commit
      // order, wrapped in an object so `async` does not unwrap/await it while holding the lock.
      return { delivery: this.notifications.deliver(updated, event, () => this.disposed) }
    })
    if (committed !== undefined) {
      await committed.delivery
    }
  }

  private async handleProgress(delegationId: string, summary: string): Promise<void> {
    if (this.disposed || this.closingIds.has(delegationId) || summary.trim().length === 0) return
    const current = this.deps.repository.getDelegation(delegationId)
    if (current === undefined || current.status === 'closed' || current.status === 'cancelled') {
      return
    }
    const event = this.notifications.buildEvent(current, 'progress', {
      turnIndex:
        current.turns.length > 0 ? current.turns[current.turns.length - 1]?.turnIndex : undefined,
      outputPreview: truncatePreview(summary, MAX_PROMPT_PREVIEW_CHARS).preview,
    })
    await this.notifications.deliver(current, event, () => this.disposed)
  }

  private async handleProcessExit(
    delegationId: string,
    code: number | null,
    signal: string | null,
    stderrTail: string,
  ): Promise<void> {
    if (this.disposed || this.closingIds.has(delegationId)) return
    const committed = await this.withDelegationLock(delegationId, async () => {
      this.handles.delete(delegationId)
      const current = this.deps.repository.getDelegation(delegationId)
      if (current === undefined) return undefined
      if (current.status === 'closed' || current.status === 'cancelled') return undefined

      const nowIso = new Date(this.clock.now()).toISOString()
      const detail = stderrTail.trim()
      const errorMessage = `Subagent process exited unexpectedly (code=${code ?? 'null'}, signal=${signal ?? 'none'})${detail.length > 0 ? `: ${detail}` : ''}`
      const turns = markAllOpenTurnsFailed(current.turns, nowIso, errorMessage)
      const updated: DelegationRecord = {
        ...current,
        status: 'failed',
        turns,
        lastError: errorMessage,
        updatedAt: nowIso,
      }
      await this.deps.repository.putDelegation(updated)
      const event = this.notifications.buildEvent(updated, 'exited', {
        turnIndex: turns.length > 0 ? turns[turns.length - 1]?.turnIndex : undefined,
        ok: false,
        error: errorMessage,
      })
      return { delivery: this.notifications.deliver(updated, event, () => this.disposed) }
    })
    if (committed !== undefined) {
      await committed.delivery
    }
  }

  private withDelegationLock<T>(delegationId: string, fn: () => Promise<T>): Promise<T> {
    const existing = this.deps.repository.getDelegation(delegationId)
    const lockKey =
      existing?.groupId !== undefined
        ? groupCoordinationKey(existing.parentSessionId, existing.groupId)
        : `delegation:${delegationId}`
    return this.mutations.enqueue(lockKey, fn)
  }
}
