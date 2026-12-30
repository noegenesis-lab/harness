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
import {
  DelegationOutputStore,
  type ReadDelegationOutputOptions,
  type ReadDelegationOutputResult,
} from './delegation-output.js'
import type {
  DelegationDriver,
  DelegationSessionHandle,
  DelegationTurnResult,
} from './delegation-ports.js'
import { KeyedQueue } from './keyed-queue.js'
import {
  type Clock,
  type DelegationRepository,
  type DelegationTargetDispatcher,
  type FileSystemPort,
  type Logger,
  noopLogger,
  systemClock,
} from './ports.js'

export type {
  ReadDelegationOutputOptions,
  ReadDelegationOutputResult,
} from './delegation-output.js'

const MAX_PROMPT_PREVIEW_CHARS = 512
const DEFAULT_WAIT_TIMEOUT_MS = 10_000
const MAX_WAIT_TIMEOUT_MS = 30_000

export interface DelegationServiceConfig {
  /** Maximum characters stored inline in turn `outputPreview` before spilling to disk. */
  readonly maxPreviewChars?: number
  /** Optional root directory for spilled full outputs (defaults to `<scriptsDir>/../delegations`). */
  readonly outputsDir?: string
  /** Optional opt-in recursion depth cap (`undefined` = unlimited, per maximum-freedom principle). */
  readonly maxDepth?: number
  /** Optional opt-in active (`starting` + `running`) agent concurrency cap (`undefined` = unlimited). */
  readonly maxActiveAgents?: number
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
  /** Explicit caller delegation ID (e.g. from `NOEMA_CALLER_DELEGATION_ID`) for multi-level recursion. */
  readonly callerDelegationId?: string
  /** Optional root run identifier inherited across the delegation tree (defaults to new root ID). */
  readonly rootRunId?: string
  /** Optional host identifier initiating the delegation (e.g. `dsh`, `pi`, `agy`, `codex`, `daemon`). */
  readonly callerHost?: string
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
  readonly rootRunId: string
  readonly parentDelegationId?: string
  readonly callerHost?: string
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

export interface CloseManyDelegationsRequest {
  readonly delegationIds?: readonly string[]
  readonly groupId?: string
  readonly rootRunId?: string
  readonly parentSessionId?: string
  readonly cascade?: boolean
}

export interface CancelSubtreeRequest {
  readonly delegationId?: string
  readonly rootRunId?: string
}

export interface CloseManyDelegationsResult {
  readonly delegations: readonly DelegationRecord[]
  readonly errors: readonly { readonly delegationId: string; readonly error: string }[]
}

export interface PruneDelegationsRequest {
  readonly delegationIds?: readonly string[]
  readonly groupId?: string
  readonly parentSessionId?: string
  readonly includeFailed?: boolean
  readonly olderThanMs?: number
}

export interface PruneDelegationsResult {
  readonly prunedIds: readonly string[]
  readonly removedOutputFiles: number
}

export interface WaitDelegationRequest {
  readonly delegationId?: string
  readonly groupId?: string
  readonly parentSessionId?: string
  readonly waitFor?: 'any' | 'all'
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
}

export interface WaitDelegationResult {
  readonly settled: boolean
  readonly timedOut: boolean
  readonly delegations: readonly DelegationRecord[]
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
  private readonly closingHandles = new WeakSet<DelegationSessionHandle>()
  private readonly pendingReaps = new Set<Promise<void>>()
  private readonly waiters = new Set<() => void>()
  private readonly mutations = new KeyedQueue()
  private readonly sendQueue = new KeyedQueue()
  private readonly targetDispatcher: DelegationTargetDispatcher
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
    this.targetDispatcher = {
      wakeupDelegation: async (delegationId, mode, text) => {
        const res = await this.send({ delegationId, message: text, mode })
        return { sessionId: res.delegationId }
      },
    }
    const host = deps.wakeupService as Partial<{
      setDelegationDispatcher(dispatcher: DelegationTargetDispatcher | undefined): void
      getDelegationDispatcher(): DelegationTargetDispatcher | undefined
    }>
    if (
      typeof host.setDelegationDispatcher === 'function' &&
      host.getDelegationDispatcher?.() === undefined
    ) {
      host.setDelegationDispatcher(this.targetDispatcher)
    }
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
    const host = this.deps.wakeupService as Partial<{
      setDelegationDispatcher(dispatcher: DelegationTargetDispatcher | undefined): void
      getDelegationDispatcher(): DelegationTargetDispatcher | undefined
    }>
    if (
      typeof host.setDelegationDispatcher === 'function' &&
      host.getDelegationDispatcher?.() === this.targetDispatcher
    ) {
      host.setDelegationDispatcher(undefined)
    }
    this.notifyWaiters()
    const entries = [...this.handles.entries()]
    this.handles.clear()
    for (const [id, handle] of entries) {
      this.scheduleReap(id, handle)
    }
    while (this.pendingReaps.size > 0) {
      await Promise.allSettled([...this.pendingReaps])
    }
  }

  listDelegations(filter?: {
    readonly groupId?: string
    readonly rootRunId?: string
    readonly parentDelegationId?: string
    readonly status?: DelegationStatus
    readonly parentSessionId?: string
  }): DelegationRecord[] {
    return this.deps.repository.listDelegations().filter((r) => {
      if (filter?.groupId !== undefined && r.groupId !== filter.groupId) return false
      if (filter?.rootRunId !== undefined && r.rootRunId !== filter.rootRunId) return false
      if (
        filter?.parentDelegationId !== undefined &&
        r.parentDelegationId !== filter.parentDelegationId
      ) {
        return false
      }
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

    const id = `del-${sanitizeFragment(req.name ?? req.harness)}-${randomUUID().slice(0, 8)}`
    let depth: number
    let rootRunId: string
    let parentDelegationId: string | undefined
    let parentSessionId = req.parentSessionId
    let callerHost = req.callerHost

    if (req.callerDelegationId !== undefined && req.callerDelegationId.trim().length > 0) {
      const callerId = req.callerDelegationId.trim()
      const caller = this.deps.repository.getDelegation(callerId)
      if (caller === undefined) {
        throw new Error(`Caller delegation "${callerId}" not found`)
      }
      parentDelegationId = caller.id
      depth = caller.depth + 1
      rootRunId = caller.rootRunId ?? caller.id
      if (parentSessionId.trim().length === 0) {
        parentSessionId = caller.parentSessionId
      }
      if (callerHost === undefined && caller.callerHost !== undefined) {
        callerHost = caller.callerHost
      }
    } else {
      const inheritedDepth = Number.parseInt(process.env.NOEMA_DELEGATION_DEPTH ?? '0', 10)
      depth = (Number.isFinite(inheritedDepth) && inheritedDepth >= 0 ? inheritedDepth : 0) + 1
      rootRunId = req.rootRunId?.trim() || id
    }

    if (this.config.maxDepth !== undefined && depth > this.config.maxDepth) {
      throw new Error(
        `Delegation depth ${depth} exceeds configured maxDepth ${this.config.maxDepth}`,
      )
    }

    const cwd = req.cwd?.trim() || this.config.defaultCwd || process.cwd()

    // Serialize group rule binding + initial record insertion with concurrent group closures
    // while keeping driver startup outside the lock so fan-out launches remain parallel.
    const setupKey =
      req.groupId !== undefined
        ? groupCoordinationKey(parentSessionId, req.groupId, parentDelegationId)
        : `delegation:${id}`

    const insertInitialRecord = async () => {
      if (this.disposed) {
        throw new Error('DelegationService is disposed')
      }
      if (this.config.maxActiveAgents !== undefined) {
        const activeCount = this.deps.repository
          .listDelegations()
          .filter((r) => r.status === 'starting' || r.status === 'running').length
        if (activeCount >= this.config.maxActiveAgents) {
          throw new Error(
            `Active delegation count (${activeCount}) reached configured maxActiveAgents (${this.config.maxActiveAgents})`,
          )
        }
      }
      const nowIso = new Date(this.clock.now()).toISOString()
      const binding = await this.notifications.bindRuleForSpawn({
        delegationId: id,
        parentSessionId,
        harness: req.harness,
        notifyMode,
        ...(parentDelegationId === undefined ? {} : { parentDelegationId }),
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
        parentSessionId,
        rootRunId,
        harness: req.harness,
        cwd,
        status: 'starting',
        depth,
        notifyMode,
        turns: [firstTurn],
        createdAt: nowIso,
        updatedAt: nowIso,
        ...(parentDelegationId === undefined ? {} : { parentDelegationId }),
        ...(callerHost === undefined ? {} : { callerHost }),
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
    }

    const { initialRecord, notifyRuleId, createdDedicatedRule } =
      this.config.maxActiveAgents !== undefined
        ? await this.mutations.enqueue('spawn:limits', () =>
            this.mutations.enqueue(setupKey, insertInitialRecord),
          )
        : await this.mutations.enqueue(setupKey, insertInitialRecord)

    try {
      const handle = await this.launchDriverHandle(driver, initialRecord, req.resumeSessionId)
      if (this.disposed) {
        await this.closeHandleSilently(id, handle)
        throw new Error('DelegationService is disposed')
      }

      const registered = await this.withDelegationLock(id, async () => {
        const currentAfterLaunch = this.deps.repository.getDelegation(id)
        if (
          this.disposed ||
          currentAfterLaunch === undefined ||
          currentAfterLaunch.status === 'closed' ||
          currentAfterLaunch.status === 'cancelled'
        ) {
          const reason = this.disposed
            ? 'DelegationService is disposed'
            : `Delegation "${id}" was ${currentAfterLaunch?.status ?? 'removed'} during startup`
          return { ok: false as const, reason }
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
        // Enqueue initial prompt onto per-delegation sendQueue while inside the lock
        // so turn delivery order matches turn commit order without holding mutation locks.
        const sendTask = this.enqueueHandleSend(id, handle, req.prompt, 'prompt')
        return { ok: true as const, record: runningRecord, sendTask }
      })

      if (!registered.ok) {
        await this.closeHandleSilently(id, handle)
        throw new Error(registered.reason)
      }

      await registered.sendTask

      const latest = this.deps.repository.getDelegation(id) ?? registered.record
      return {
        delegationId: id,
        status: latest.status,
        harness: latest.harness,
        cwd: latest.cwd,
        depth: latest.depth,
        rootRunId: latest.rootRunId ?? rootRunId,
        notifyMode: latest.notifyMode,
        ...(latest.parentDelegationId === undefined
          ? {}
          : { parentDelegationId: latest.parentDelegationId }),
        ...(latest.callerHost === undefined ? {} : { callerHost: latest.callerHost }),
        ...(latest.groupId === undefined ? {} : { groupId: latest.groupId }),
        ...(latest.name === undefined ? {} : { name: latest.name }),
        ...(latest.notifyRuleId === undefined ? {} : { notifyRuleId: latest.notifyRuleId }),
        ...(latest.remoteSessionId === undefined
          ? {}
          : { remoteSessionId: latest.remoteSessionId }),
      }
    } catch (error: unknown) {
      const errMsg = error instanceof Error ? error.message : String(error)
      let detachedHandle: DelegationSessionHandle | undefined
      try {
        await this.withDelegationLock(id, async () => {
          const handle = this.handles.get(id)
          if (handle !== undefined) {
            this.handles.delete(id)
            this.closingHandles.add(handle)
            detachedHandle = handle
          }
          const failIso = new Date(this.clock.now()).toISOString()
          const current = this.deps.repository.getDelegation(id)
          if (current === undefined) return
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
      } finally {
        if (detachedHandle !== undefined) {
          await this.closeHandleSilently(id, detachedHandle)
        }
        this.notifyWaiters()
      }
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

    const prepared = await this.withDelegationLock(req.delegationId, async () => {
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

      const existingHandle = this.handles.get(record.id)
      if (existingHandle === undefined) {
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
        return { needsLaunch: true as const, driver, record }
      }

      const committed = await this.commitTurnForSend(record, existingHandle, req.message, req.mode)
      const sendTask = this.enqueueHandleSend(
        req.delegationId,
        existingHandle,
        req.message,
        committed.mode,
      )
      return {
        needsLaunch: false as const,
        resumed: false,
        sendTask,
        ...committed,
      }
    })

    let sendTask: Promise<void>
    let resumed: boolean
    let nextTurnIndex: number
    let runningRecord: DelegationRecord

    if (prepared.needsLaunch) {
      // Cold-resume subprocess startup happens strictly outside all locks.
      const launchedHandle = await this.launchDriverHandle(
        prepared.driver,
        prepared.record,
        prepared.record.remoteSessionId,
      )

      const postLaunch = await this.withDelegationLock(req.delegationId, async () => {
        const afterResume = this.deps.repository.getDelegation(req.delegationId)
        if (
          this.disposed ||
          afterResume === undefined ||
          afterResume.status === 'closed' ||
          afterResume.status === 'cancelled'
        ) {
          this.closingHandles.add(launchedHandle)
          const reason = this.disposed
            ? 'DelegationService is disposed'
            : `Delegation "${req.delegationId}" is ${afterResume?.status ?? 'removed'} and cannot accept messages`
          return { ok: false as const, reason }
        }

        const concurrentHandle = this.handles.get(req.delegationId)
        let activeHandle: DelegationSessionHandle
        let redundantHandle: DelegationSessionHandle | undefined
        let didResume: boolean

        if (concurrentHandle !== undefined) {
          activeHandle = concurrentHandle
          redundantHandle = launchedHandle
          this.closingHandles.add(launchedHandle)
          didResume = false
        } else {
          this.handles.set(req.delegationId, launchedHandle)
          activeHandle = launchedHandle
          didResume = true
        }

        const committed = await this.commitTurnForSend(
          afterResume,
          activeHandle,
          req.message,
          req.mode,
        )
        const queuedSend = this.enqueueHandleSend(
          req.delegationId,
          activeHandle,
          req.message,
          committed.mode,
        )
        return {
          ok: true as const,
          sendTask: queuedSend,
          redundantHandle,
          resumed: didResume,
          ...committed,
        }
      })

      if (!postLaunch.ok) {
        await this.closeHandleSilently(req.delegationId, launchedHandle)
        throw new Error(postLaunch.reason)
      }

      if (postLaunch.redundantHandle !== undefined) {
        // Close duplicate handle silently without suppressing the live handle's callbacks.
        void this.scheduleReap(req.delegationId, postLaunch.redundantHandle)
      }

      sendTask = postLaunch.sendTask
      resumed = postLaunch.resumed
      nextTurnIndex = postLaunch.nextTurnIndex
      runningRecord = postLaunch.runningRecord
    } else {
      sendTask = prepared.sendTask
      resumed = prepared.resumed
      nextTurnIndex = prepared.nextTurnIndex
      runningRecord = prepared.runningRecord
    }

    try {
      await sendTask
    } catch (error: unknown) {
      const errMsg = error instanceof Error ? error.message : String(error)
      await this.withDelegationLock(req.delegationId, async () => {
        const current = this.deps.repository.getDelegation(req.delegationId)
        if (current === undefined) return
        if (current.status === 'closed' || current.status === 'cancelled') return

        const failIso = new Date(this.clock.now()).toISOString()
        const updatedTurns = markTurnIndexFailed(current.turns, nextTurnIndex, failIso, errMsg)
        const hasRemainingOpenTurn = updatedTurns.some((turn) => turn.settledAt === undefined)
        const nextStatus: DelegationStatus =
          current.status === 'failed' ? 'failed' : hasRemainingOpenTurn ? 'running' : 'idle'
        await this.deps.repository.putDelegation({
          ...current,
          status: nextStatus,
          turns: updatedTurns,
          lastError: errMsg,
          updatedAt: failIso,
        })
      })
      this.notifyWaiters()
      throw error
    }

    const afterSend = this.deps.repository.getDelegation(req.delegationId) ?? runningRecord
    return {
      delegationId: req.delegationId,
      status: afterSend.status,
      turnIndex: nextTurnIndex,
      resumed,
      ...(afterSend.remoteSessionId === undefined
        ? {}
        : { remoteSessionId: afterSend.remoteSessionId }),
    }
  }

  async abort(delegationId: string): Promise<DelegationRecord> {
    const record = this.deps.repository.getDelegation(delegationId)
    if (record === undefined) {
      throw new Error(`Delegation "${delegationId}" not found`)
    }
    const handle = this.handles.get(delegationId)
    if (handle !== undefined) {
      await handle.abort()
    }
    return this.deps.repository.getDelegation(delegationId) ?? record
  }

  async close(delegationId: string, cancel = false): Promise<DelegationRecord> {
    const existing = this.deps.repository.getDelegation(delegationId)
    if (existing === undefined) {
      throw new Error(`Delegation "${delegationId}" not found`)
    }

    // Acquire group lock (when grouped) -> per-delegation lock strictly for fast metadata
    // commit and group-rule completion; subprocess reaping runs asynchronously outside locks.
    const updated = await this.withGroupThenDelegationLock(existing, async () => {
      const record = this.deps.repository.getDelegation(delegationId)
      if (record === undefined) {
        throw new Error(`Delegation "${delegationId}" not found`)
      }

      const nowIso = new Date(this.clock.now()).toISOString()
      const finalStatus: DelegationStatus = cancel ? 'cancelled' : 'closed'
      const next: DelegationRecord = {
        ...record,
        status: finalStatus,
        updatedAt: nowIso,
      }
      await this.deps.repository.putDelegation(next)

      const detached = this.handles.get(delegationId)
      if (detached !== undefined) {
        this.handles.delete(delegationId)
        // Register in pendingReaps synchronously before awaiting completeRuleOnClose so a
        // concurrent dispose() always observes and awaits this subprocess reap; handle.close()
        // itself is microtask-deferred so no subprocess I/O executes synchronously in the lock.
        void this.scheduleReap(delegationId, detached)
      }
      await this.notifications.completeRuleOnClose(next)
      return next
    })

    this.notifyWaiters()
    return updated
  }

  async closeMany(
    filter: CloseManyDelegationsRequest,
    cancel = false,
  ): Promise<CloseManyDelegationsResult> {
    if (cancel && filter.cascade === true) {
      if (filter.delegationIds !== undefined && filter.delegationIds.length > 0) {
        const delegations: DelegationRecord[] = []
        const seen = new Set<string>()
        const errors: Array<{ readonly delegationId: string; readonly error: string }> = []
        for (const id of new Set(filter.delegationIds)) {
          const res = await this.cancelSubtree({ delegationId: id })
          for (const rec of res.delegations) {
            if (!seen.has(rec.id)) {
              seen.add(rec.id)
              delegations.push(rec)
            }
          }
          errors.push(...res.errors)
        }
        return { delegations, errors }
      }
      if (filter.rootRunId !== undefined) {
        return this.cancelSubtree({ rootRunId: filter.rootRunId })
      }
    }

    let targetIds: string[]
    if (filter.delegationIds !== undefined) {
      targetIds = [...new Set(filter.delegationIds)]
    } else if (
      filter.groupId !== undefined ||
      filter.rootRunId !== undefined ||
      filter.parentSessionId !== undefined
    ) {
      targetIds = this.listDelegations({
        ...(filter.groupId === undefined ? {} : { groupId: filter.groupId }),
        ...(filter.rootRunId === undefined ? {} : { rootRunId: filter.rootRunId }),
        ...(filter.parentSessionId === undefined
          ? {}
          : { parentSessionId: filter.parentSessionId }),
      })
        .filter((r) => r.status !== 'closed' && r.status !== 'cancelled')
        .map((r) => r.id)
    } else {
      throw new Error(
        'At least one of delegationIds, groupId, rootRunId, or parentSessionId is required',
      )
    }

    const delegations: DelegationRecord[] = []
    const errors: Array<{ readonly delegationId: string; readonly error: string }> = []
    await Promise.all(
      targetIds.map(async (id) => {
        try {
          const closed = await this.close(id, cancel)
          delegations.push(closed)
        } catch (error: unknown) {
          errors.push({
            delegationId: id,
            error: error instanceof Error ? error.message : String(error),
          })
        }
      }),
    )

    return { delegations, errors }
  }

  /**
   * Cancel a delegation subtree rooted at `delegationId` (following `parentDelegationId`
   * links) or all delegations sharing `rootRunId`. Cancels descendants leaves-first so
   * child processes are always detached before parent state completes.
   */
  async cancelSubtree(selector: CancelSubtreeRequest): Promise<CloseManyDelegationsResult> {
    if (selector.delegationId === undefined && selector.rootRunId === undefined) {
      throw new Error('Either delegationId or rootRunId is required for cancelSubtree')
    }

    const all = this.deps.repository.listDelegations()
    const targetIds: string[] = []

    if (selector.delegationId !== undefined) {
      const childrenByParent = new Map<string, DelegationRecord[]>()
      for (const rec of all) {
        if (rec.parentDelegationId !== undefined) {
          const list = childrenByParent.get(rec.parentDelegationId) ?? []
          list.push(rec)
          childrenByParent.set(rec.parentDelegationId, list)
        }
      }
      const rootExists = all.some((rec) => rec.id === selector.delegationId)
      if (!rootExists) {
        return {
          delegations: [],
          errors: [
            {
              delegationId: selector.delegationId,
              error: `Delegation "${selector.delegationId}" not found`,
            },
          ],
        }
      }
      const visited = new Set<string>()
      const queue: string[] = [selector.delegationId]
      while (queue.length > 0) {
        const currentId = queue.shift()
        if (currentId === undefined || visited.has(currentId)) continue
        visited.add(currentId)
        targetIds.push(currentId)
        for (const child of childrenByParent.get(currentId) ?? []) {
          if (!visited.has(child.id)) queue.push(child.id)
        }
      }
      targetIds.reverse()
    } else if (selector.rootRunId !== undefined) {
      const matched = all
        .filter((rec) => rec.rootRunId === selector.rootRunId || rec.id === selector.rootRunId)
        .sort((a, b) => b.depth - a.depth)
      for (const rec of matched) {
        if (rec.status !== 'closed' && rec.status !== 'cancelled') {
          targetIds.push(rec.id)
        }
      }
    }

    const delegations: DelegationRecord[] = []
    const errors: Array<{ readonly delegationId: string; readonly error: string }> = []
    for (const id of targetIds) {
      try {
        const rec = this.deps.repository.getDelegation(id)
        if (rec === undefined || rec.status === 'closed' || rec.status === 'cancelled') continue
        const cancelled = await this.close(id, true)
        delegations.push(cancelled)
      } catch (error: unknown) {
        errors.push({
          delegationId: id,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
    return { delegations, errors }
  }

  async prune(filter?: PruneDelegationsRequest): Promise<PruneDelegationsResult> {
    if (
      filter?.olderThanMs !== undefined &&
      (typeof filter.olderThanMs !== 'number' ||
        !Number.isFinite(filter.olderThanMs) ||
        filter.olderThanMs < 0)
    ) {
      throw new Error('olderThanMs must be a non-negative finite number')
    }

    const idSet = filter?.delegationIds !== undefined ? new Set(filter.delegationIds) : undefined
    const includeFailed = filter?.includeFailed === true
    const cutoffMs =
      filter?.olderThanMs !== undefined ? this.clock.now() - filter.olderThanMs : undefined

    const isPrunableStatus = (status: DelegationStatus): boolean =>
      status === 'closed' || status === 'cancelled' || (includeFailed && status === 'failed')

    const candidates = this.deps.repository.listDelegations().filter((record) => {
      if (!isPrunableStatus(record.status)) return false
      if (this.handles.has(record.id)) return false
      if (idSet !== undefined && !idSet.has(record.id)) return false
      if (filter?.groupId !== undefined && record.groupId !== filter.groupId) return false
      if (
        filter?.parentSessionId !== undefined &&
        record.parentSessionId !== filter.parentSessionId
      ) {
        return false
      }
      if (cutoffMs !== undefined && Date.parse(record.updatedAt) > cutoffMs) {
        return false
      }
      return true
    })

    const prunedIds: string[] = []
    let removedOutputFiles = 0

    for (const candidate of candidates) {
      const removedRecord = await this.withGroupThenDelegationLock(candidate, async () => {
        const current = this.deps.repository.getDelegation(candidate.id)
        if (current === undefined) return undefined
        if (!isPrunableStatus(current.status) || this.handles.has(current.id)) return undefined
        const deleted = await this.deps.repository.deleteDelegation(current.id)
        if (!deleted) return undefined
        if (current.status === 'failed' && current.notifyRuleId !== undefined) {
          await this.notifications.completeRuleOnClose(current)
        }
        return current
      })
      if (removedRecord !== undefined) {
        prunedIds.push(removedRecord.id)
        removedOutputFiles += await this.outputStore.cleanupDelegationOutputs(removedRecord)
      }
    }

    return { prunedIds, removedOutputFiles }
  }

  async wait(req: WaitDelegationRequest): Promise<WaitDelegationResult> {
    if (req.delegationId === undefined && req.groupId === undefined) {
      throw new Error('Either delegationId or groupId is required for wait')
    }
    const waitFor = req.waitFor ?? 'all'
    if (waitFor !== 'any' && waitFor !== 'all') {
      throw new Error('waitFor must be "any" or "all"')
    }
    if (
      req.timeoutMs !== undefined &&
      (typeof req.timeoutMs !== 'number' || !Number.isFinite(req.timeoutMs))
    ) {
      throw new Error('timeoutMs must be a finite number')
    }
    const timeoutMs =
      req.timeoutMs === undefined
        ? DEFAULT_WAIT_TIMEOUT_MS
        : Math.min(MAX_WAIT_TIMEOUT_MS, Math.max(1, Math.floor(req.timeoutMs)))

    if (
      req.delegationId !== undefined &&
      this.deps.repository.getDelegation(req.delegationId) === undefined
    ) {
      throw new Error(`Delegation "${req.delegationId}" not found`)
    }

    const snapshotTargets = (): DelegationRecord[] => {
      if (req.delegationId !== undefined) {
        const rec = this.deps.repository.getDelegation(req.delegationId)
        return rec === undefined ? [] : [rec]
      }
      return this.listDelegations({
        ...(req.groupId === undefined ? {} : { groupId: req.groupId }),
        ...(req.parentSessionId === undefined ? {} : { parentSessionId: req.parentSessionId }),
      })
    }

    const isSettled = (targets: readonly DelegationRecord[]): boolean => {
      if (targets.length === 0) return true
      if (waitFor === 'any') {
        return targets.some((r) => r.status !== 'starting' && r.status !== 'running')
      }
      return targets.every((r) => r.status !== 'starting' && r.status !== 'running')
    }

    const initialTargets = snapshotTargets()
    if (initialTargets.length === 0) {
      return { settled: false, timedOut: false, delegations: [] }
    }
    if (isSettled(initialTargets)) {
      return { settled: true, timedOut: false, delegations: initialTargets }
    }
    if (this.disposed || req.signal?.aborted) {
      return { settled: false, timedOut: false, delegations: initialTargets }
    }

    return new Promise<WaitDelegationResult>((resolve) => {
      let finished = false

      const finish = (settled: boolean, timedOut: boolean) => {
        if (finished) return
        finished = true
        clearTimeout(timer)
        this.waiters.delete(onStateChange)
        req.signal?.removeEventListener('abort', onAbort)
        resolve({ settled, timedOut, delegations: snapshotTargets() })
      }

      const onStateChange = () => {
        const current = snapshotTargets()
        if (isSettled(current)) {
          finish(true, false)
        } else if (this.disposed) {
          finish(false, false)
        }
      }

      const onAbort = () => {
        const current = snapshotTargets()
        finish(isSettled(current), false)
      }

      const timer = setTimeout(() => {
        const current = snapshotTargets()
        const settled = isSettled(current)
        finish(settled, !settled)
      }, timeoutMs)
      timer.unref?.()

      this.waiters.add(onStateChange)
      req.signal?.addEventListener('abort', onAbort, { once: true })

      if (req.signal?.aborted) {
        onAbort()
      } else {
        onStateChange()
      }
    })
  }

  async readOutput(
    delegationId: string,
    turnIndex?: number,
    options?: ReadDelegationOutputOptions,
  ): Promise<ReadDelegationOutputResult> {
    const record = this.deps.repository.getDelegation(delegationId)
    if (record === undefined) {
      throw new Error(`Delegation "${delegationId}" not found`)
    }
    return this.outputStore.readOutput(record, turnIndex, options)
  }

  // ---- Internal Driver Lifecycle Wiring ----

  private async commitTurnForSend(
    record: DelegationRecord,
    handle: DelegationSessionHandle,
    message: string,
    requestedMode?: DelegationSendMode,
  ): Promise<{
    readonly nextTurnIndex: number
    readonly mode: DelegationSendMode
    readonly runningRecord: DelegationRecord
  }> {
    const nowIso = new Date(this.clock.now()).toISOString()
    const nextTurnIndex = record.turns.length + 1
    const nextTurn: DelegationTurnRecord = {
      turnIndex: nextTurnIndex,
      sentAt: nowIso,
      promptPreview: truncatePreview(message, MAX_PROMPT_PREVIEW_CHARS).preview,
    }
    const remoteSessionId = handle.remoteSessionId ?? record.remoteSessionId
    const { lastError: _dropError, ...rest } = record
    const runningRecord: DelegationRecord = {
      ...rest,
      status: 'running',
      turns: [...record.turns, nextTurn],
      updatedAt: nowIso,
      ...(remoteSessionId === undefined ? {} : { remoteSessionId }),
    }
    await this.deps.repository.putDelegation(runningRecord)
    const mode: DelegationSendMode =
      requestedMode ?? (record.status === 'running' ? 'followup' : 'prompt')
    return { nextTurnIndex, mode, runningRecord }
  }

  private enqueueHandleSend(
    delegationId: string,
    handle: DelegationSessionHandle,
    message: string,
    mode: DelegationSendMode,
  ): Promise<void> {
    return this.sendQueue.enqueue(delegationId, async () => {
      if (
        this.disposed ||
        this.handles.get(delegationId) !== handle ||
        this.closingHandles.has(handle)
      ) {
        throw new Error(`Delegation "${delegationId}" is no longer active`)
      }
      await handle.send(message, mode)
    })
  }

  private scheduleReap(delegationId: string, handle: DelegationSessionHandle): Promise<void> {
    this.closingHandles.add(handle)
    const reap = Promise.resolve()
      .then(() => handle.close())
      .catch((error: unknown) => {
        this.logger.warn(
          `Failed to close delegation "${delegationId}": ${error instanceof Error ? error.message : String(error)}`,
        )
      })
      .finally(() => {
        this.pendingReaps.delete(reap)
      })
    this.pendingReaps.add(reap)
    return reap
  }

  private async closeHandleSilently(
    delegationId: string,
    handle: DelegationSessionHandle,
  ): Promise<void> {
    await this.scheduleReap(delegationId, handle)
  }

  private notifyWaiters(): void {
    for (const wake of [...this.waiters]) {
      wake()
    }
  }

  private async launchDriverHandle(
    driver: DelegationDriver,
    record: DelegationRecord,
    resumeSessionId?: string,
  ): Promise<DelegationSessionHandle> {
    let boundHandle: DelegationSessionHandle | undefined
    let exitedBeforeBind = false
    const isUnboundOrRetired = () =>
      boundHandle === undefined || this.closingHandles.has(boundHandle)

    const handle = await driver.spawn({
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
        NOEMA_CALLER_DELEGATION_ID: record.id,
        NOEMA_PARENT_SESSION_ID: record.parentSessionId,
        ...(record.rootRunId === undefined ? {} : { NOEMA_ROOT_RUN_ID: record.rootRunId }),
      },
      onSessionId: (remoteSessionId) => {
        if (isUnboundOrRetired()) return
        void this.handleSessionIdUpdate(record.id, remoteSessionId, boundHandle).catch(
          (error: unknown) => {
            this.logger.error(
              `Delegation "${record.id}" sessionId update failed: ${error instanceof Error ? error.message : String(error)}`,
            )
          },
        )
      },
      onTurnSettled: (result) => {
        if (isUnboundOrRetired()) return
        void this.handleTurnSettled(record.id, result, boundHandle).catch((error: unknown) => {
          this.logger.error(
            `Delegation "${record.id}" turn settlement handling failed: ${error instanceof Error ? error.message : String(error)}`,
          )
        })
      },
      onProgress: (summary) => {
        if (isUnboundOrRetired()) return
        void this.handleProgress(record.id, summary, boundHandle).catch((error: unknown) => {
          this.logger.error(
            `Delegation "${record.id}" progress handling failed: ${error instanceof Error ? error.message : String(error)}`,
          )
        })
      },
      onExit: (code, signal, stderrTail) => {
        if (boundHandle === undefined) {
          exitedBeforeBind = true
          return
        }
        if (this.closingHandles.has(boundHandle)) return
        void this.handleProcessExit(record.id, code, signal, stderrTail, boundHandle).catch(
          (error: unknown) => {
            this.logger.error(
              `Delegation "${record.id}" exit handling failed: ${error instanceof Error ? error.message : String(error)}`,
            )
          },
        )
      },
    })
    if (exitedBeforeBind) {
      await this.closeHandleSilently(record.id, handle)
      throw new Error(`Delegation "${record.id}" subprocess exited during startup`)
    }
    boundHandle = handle
    return handle
  }

  private async handleSessionIdUpdate(
    delegationId: string,
    remoteSessionId: string,
    sourceHandle?: DelegationSessionHandle,
  ): Promise<void> {
    if (this.disposed || remoteSessionId.trim().length === 0) return
    if (sourceHandle === undefined || this.closingHandles.has(sourceHandle)) return
    await this.withDelegationLock(delegationId, async () => {
      if (
        this.closingHandles.has(sourceHandle) ||
        this.handles.get(delegationId) !== sourceHandle
      ) {
        return
      }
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
    sourceHandle?: DelegationSessionHandle,
  ): Promise<void> {
    if (this.disposed) return
    if (sourceHandle === undefined || this.closingHandles.has(sourceHandle)) return
    const existing = this.deps.repository.getDelegation(delegationId)
    if (existing === undefined) return

    const committed = await this.withGroupThenDelegationLock(existing, async () => {
      if (this.closingHandles.has(sourceHandle)) return undefined
      if (this.handles.get(delegationId) !== sourceHandle) {
        return undefined
      }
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
        ...(result.metrics === undefined ? {} : { metrics: result.metrics }),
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
        ...(result.metrics === undefined ? {} : { metrics: result.metrics }),
      })
      // Enqueue delivery synchronously inside the coordination lock so group settlement
      // order strictly matches commit order without awaiting downstream dispatch in lock.
      return { delivery: this.notifications.deliver(updated, event, () => this.disposed) }
    })
    if (committed !== undefined) {
      this.notifyWaiters()
      await committed.delivery
    }
  }

  private async handleProgress(
    delegationId: string,
    summary: string,
    sourceHandle?: DelegationSessionHandle,
  ): Promise<void> {
    if (this.disposed || summary.trim().length === 0) return
    if (sourceHandle === undefined || this.closingHandles.has(sourceHandle)) return
    if (this.handles.get(delegationId) !== sourceHandle) {
      return
    }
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
    sourceHandle?: DelegationSessionHandle,
  ): Promise<void> {
    if (this.disposed) return
    if (sourceHandle === undefined || this.closingHandles.has(sourceHandle)) return
    const existing = this.deps.repository.getDelegation(delegationId)
    if (existing === undefined) return

    const committed = await this.withGroupThenDelegationLock(existing, async () => {
      if (this.closingHandles.has(sourceHandle)) return undefined
      if (this.handles.get(delegationId) !== sourceHandle) {
        return undefined
      }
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
      this.notifyWaiters()
      await committed.delivery
    }
  }

  private withDelegationLock<T>(delegationId: string, fn: () => Promise<T>): Promise<T> {
    return this.mutations.enqueue(`delegation:${delegationId}`, fn)
  }

  /**
   * Strict lock hierarchy (`group` -> `delegation`) used only for brief metadata
   * commits that inspect or coordinate group-wide state (`close`, `handleTurnSettled`,
   * `handleProcessExit`). Never holds any lock across subprocess I/O.
   */
  private withGroupThenDelegationLock<T>(
    record: Pick<DelegationRecord, 'id' | 'parentSessionId' | 'groupId' | 'parentDelegationId'>,
    fn: () => Promise<T>,
  ): Promise<T> {
    if (record.groupId === undefined) {
      return this.mutations.enqueue(`delegation:${record.id}`, fn)
    }
    return this.mutations.enqueue(
      groupCoordinationKey(record.parentSessionId, record.groupId, record.parentDelegationId),
      () => this.mutations.enqueue(`delegation:${record.id}`, fn),
    )
  }
}
