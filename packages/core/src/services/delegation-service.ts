import { createHash, randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import {
  type CustomCliProtocol,
  DEFAULT_DELEGATION_PREVIEW_CHARS,
  type DelegationEventPayload,
  type DelegationGroupSummary,
  type DelegationHarness,
  type DelegationNotifyMode,
  type DelegationRecord,
  type DelegationSendMode,
  type DelegationStatus,
  type DelegationTurnRecord,
} from '../domain/types.js'
import type {
  DelegationDriver,
  DelegationSessionHandle,
  DelegationTurnResult,
} from './delegation-ports.js'
import {
  type Clock,
  type FileSystemPort,
  type Logger,
  noopLogger,
  systemClock,
  type WakeupRepository,
} from './ports.js'
import type { WakeupService } from './wakeup-service.js'

const MAX_PROMPT_PREVIEW_CHARS = 512

export interface DelegationServiceConfig {
  readonly defaultCwd?: string
  readonly outputsDir?: string
  readonly maxPreviewChars?: number
  /** Optional recursion ceiling; undefined means unrestricted (minimal-guardrail default). */
  readonly maxDepth?: number
}

export interface DelegationServiceDeps {
  readonly repository: WakeupRepository
  readonly wakeupService: WakeupService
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

export interface ReadDelegationOutputResult {
  readonly delegationId: string
  readonly turnIndex: number
  readonly content: string
  readonly fromFile: boolean
  readonly outputFilePath?: string
}

function sanitizeFragment(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return cleaned.length > 0 ? cleaned.slice(0, 32) : 'task'
}

function truncatePreview(text: string, maxChars: number): { preview: string; truncated: boolean } {
  if (text.length <= maxChars) {
    return { preview: text, truncated: false }
  }
  return {
    preview: `${text.slice(0, maxChars)}\n... [truncated ${text.length - maxChars} chars]`,
    truncated: true,
  }
}

function computeGroupRuleId(parentSessionId: string, groupId: string): string {
  const hash = createHash('sha256')
    .update(`${parentSessionId}\0${groupId}`)
    .digest('hex')
    .slice(0, 8)
  return `delegate-group-${sanitizeFragment(groupId)}-${hash}`
}

function computeGroupSummary(
  records: readonly DelegationRecord[],
  parentSessionId: string,
  groupId: string,
): DelegationGroupSummary {
  let total = 0
  let starting = 0
  let running = 0
  let idle = 0
  let closed = 0
  let cancelled = 0
  let failed = 0
  for (const r of records) {
    if (r.parentSessionId !== parentSessionId || r.groupId !== groupId) continue
    total += 1
    switch (r.status) {
      case 'starting':
        starting += 1
        break
      case 'running':
        running += 1
        break
      case 'idle':
        idle += 1
        break
      case 'closed':
        closed += 1
        break
      case 'cancelled':
        cancelled += 1
        break
      case 'failed':
        failed += 1
        break
    }
  }
  return { total, starting, running, idle, closed, cancelled, failed }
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
  private readonly driverMap = new Map<DelegationHarness, DelegationDriver>()
  private readonly handles = new Map<string, DelegationSessionHandle>()
  private readonly closingIds = new Set<string>()
  private readonly mutations = new Map<string, Promise<unknown>>()
  private started = false
  private disposed = false

  constructor(private readonly deps: DelegationServiceDeps) {
    this.clock = deps.clock ?? systemClock
    this.logger = deps.logger ?? noopLogger
    this.config = deps.config ?? {}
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
      const turns = this.markLatestOpenTurnFailed(record.turns, nowIso, errorMessage)
      const updated: DelegationRecord = {
        ...record,
        status: 'failed',
        turns,
        lastError: errorMessage,
        updatedAt: nowIso,
      }
      await this.deps.repository.putDelegation(updated)
      await this.emitDelegationEvent(updated, 'failed', {
        turnIndex: turns.length > 0 ? turns[turns.length - 1]?.turnIndex : undefined,
        ok: false,
        error: errorMessage,
      })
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
    const nowIso = new Date(this.clock.now()).toISOString()

    let notifyRuleId: string | undefined
    let createdDedicatedRule = false
    if (notifyMode === 'on_turn') {
      const ruleId = `delegate-notify-${id}`
      await this.deps.wakeupService.putRule({
        id: ruleId,
        name: `Delegate notify (${req.name ?? id})`,
        description: `Auto-bound notification rule for delegation ${id} (${req.harness}).`,
        target: { kind: 'session', sessionId: req.parentSessionId },
        trigger: {
          ref: { kind: 'builtin', builtin: 'delegation_notify' },
          params: { mode: 'on_turn', delegationId: id },
        },
        drivers: [{ kind: 'event', source: `delegation:${id}` }],
      })
      notifyRuleId = ruleId
      createdDedicatedRule = true
    } else if (notifyMode === 'on_group_settled' && req.groupId !== undefined) {
      const ruleId = computeGroupRuleId(req.parentSessionId, req.groupId)
      const existingRule = this.deps.wakeupService.getRule(ruleId)
      if (existingRule === undefined || existingRule.status === 'completed') {
        await this.deps.wakeupService.putRule({
          id: ruleId,
          name: `Delegate group notify (${req.groupId})`,
          description: `Auto-bound fan-out settlement rule for delegation group "${req.groupId}".`,
          target: { kind: 'session', sessionId: req.parentSessionId },
          trigger: {
            ref: { kind: 'builtin', builtin: 'delegation_notify' },
            params: {
              mode: 'on_group_settled',
              groupId: req.groupId,
              parentSessionId: req.parentSessionId,
            },
          },
          drivers: [{ kind: 'event', source: 'delegation:*' }],
        })
      }
      notifyRuleId = ruleId
    }

    const firstTurn: DelegationTurnRecord = {
      turnIndex: 1,
      sentAt: nowIso,
      promptPreview: truncatePreview(req.prompt, MAX_PROMPT_PREVIEW_CHARS).preview,
    }

    const initialRecord: DelegationRecord = {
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
      ...(notifyRuleId === undefined ? {} : { notifyRuleId }),
    }
    await this.deps.repository.putDelegation(initialRecord)

    try {
      const handle = await this.launchDriverHandle(driver, initialRecord, req.resumeSessionId)
      if (this.disposed) {
        this.closingIds.add(id)
        await handle.close().catch(() => {})
        this.closingIds.delete(id)
        throw new Error('DelegationService is disposed')
      }

      const latest = await this.withDelegationLock(id, async () => {
        if (this.disposed) {
          this.closingIds.add(id)
          await handle.close().catch(() => {})
          this.closingIds.delete(id)
          throw new Error('DelegationService is disposed')
        }
        this.handles.set(id, handle)

        const currentAfterLaunch = this.deps.repository.getDelegation(id) ?? initialRecord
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
          this.closingIds.add(id)
          await handle.close().catch(() => {})
          this.closingIds.delete(id)
        }
        const failIso = new Date(this.clock.now()).toISOString()
        const current = this.deps.repository.getDelegation(id) ?? initialRecord
        await this.deps.repository.putDelegation({
          ...current,
          status: 'failed',
          turns: this.markLatestOpenTurnFailed(current.turns, failIso, errMsg),
          lastError: errMsg,
          updatedAt: failIso,
        })
      })
      if (createdDedicatedRule && notifyRuleId !== undefined) {
        await this.deps.wakeupService.completeRule(notifyRuleId).catch(() => {})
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
        if (this.disposed) {
          this.closingIds.add(record.id)
          await handle.close().catch(() => {})
          this.closingIds.delete(record.id)
          throw new Error('DelegationService is disposed')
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
        await this.deps.repository.putDelegation({
          ...current,
          status: current.status === 'running' ? 'idle' : current.status,
          turns: this.markLatestOpenTurnFailed(current.turns, failIso, errMsg),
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

      if (updated.notifyRuleId !== undefined) {
        if (updated.notifyMode === 'on_turn') {
          await this.deps.wakeupService.completeRule(updated.notifyRuleId).catch(() => {})
        } else if (updated.notifyMode === 'on_group_settled' && updated.groupId !== undefined) {
          const allGroupDone = this.deps.repository
            .listDelegations()
            .filter(
              (r) => r.parentSessionId === updated.parentSessionId && r.groupId === updated.groupId,
            )
            .every((r) => r.status === 'closed' || r.status === 'cancelled')
          if (allGroupDone) {
            await this.deps.wakeupService.completeRule(updated.notifyRuleId).catch(() => {})
          }
        }
      }

      return updated
    })
  }

  async readOutput(delegationId: string, turnIndex?: number): Promise<ReadDelegationOutputResult> {
    const record = this.deps.repository.getDelegation(delegationId)
    if (record === undefined) {
      throw new Error(`Delegation "${delegationId}" not found`)
    }
    if (record.turns.length === 0) {
      throw new Error(`Delegation "${delegationId}" has no recorded turns`)
    }
    const turn =
      turnIndex === undefined
        ? record.turns[record.turns.length - 1]
        : record.turns.find((t) => t.turnIndex === turnIndex)
    if (turn === undefined) {
      throw new Error(`Turn ${turnIndex} not found on delegation "${delegationId}"`)
    }
    if (turn.outputFilePath !== undefined) {
      const content = await this.deps.fs.readFile(turn.outputFilePath)
      return {
        delegationId,
        turnIndex: turn.turnIndex,
        content,
        fromFile: true,
        outputFilePath: turn.outputFilePath,
      }
    }
    return {
      delegationId,
      turnIndex: turn.turnIndex,
      content: turn.outputPreview ?? '',
      fromFile: false,
    }
  }

  // ---- Internal Driver Lifecycle Wiring ----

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
        void this.handleSessionIdUpdate(record.id, remoteSessionId)
      },
      onTurnSettled: (result) => {
        void this.handleTurnSettled(record.id, result)
      },
      onProgress: (summary) => {
        void this.handleProgress(record.id, summary)
      },
      onExit: (code, signal, stderrTail) => {
        void this.handleProcessExit(record.id, code, signal, stderrTail)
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
    await this.withDelegationLock(delegationId, async () => {
      const current = this.deps.repository.getDelegation(delegationId)
      if (current === undefined) return
      if (current.status === 'closed' || current.status === 'cancelled') return

      const nowIso = new Date(this.clock.now()).toISOString()
      const maxPreview = this.config.maxPreviewChars ?? DEFAULT_DELEGATION_PREVIEW_CHARS
      const { preview, truncated } = truncatePreview(result.text, maxPreview)

      const fifoQueued = result.hasQueuedTurns === true
      const openIndexes: number[] = []
      for (let i = 0; i < current.turns.length; i++) {
        if (current.turns[i]?.settledAt === undefined) {
          openIndexes.push(i)
        }
      }
      const targetIdx = fifoQueued
        ? (openIndexes[0] ?? current.turns.length - 1)
        : (openIndexes[openIndexes.length - 1] ?? current.turns.length - 1)
      const targetTurnIndex = targetIdx >= 0 ? (current.turns[targetIdx]?.turnIndex ?? 1) : 1

      let outputFilePath: string | undefined
      if (truncated) {
        const baseDir =
          this.config.outputsDir ?? join(dirname(this.deps.fs.defaultScriptsDir()), 'delegations')
        const candidatePath = join(baseDir, delegationId, `turn-${targetTurnIndex}.txt`)
        try {
          await this.deps.fs.writeFile(candidatePath, result.text)
          outputFilePath = candidatePath
        } catch (error: unknown) {
          this.logger.warn(
            `Failed to persist full delegation output to "${candidatePath}": ${error instanceof Error ? error.message : String(error)}`,
          )
        }
      }

      const updatedTurns = this.settleTurns(current.turns, nowIso, fifoQueued, {
        ok: result.ok,
        ...(result.aborted === undefined ? {} : { aborted: result.aborted }),
        outputPreview: preview,
        ...(outputFilePath === undefined ? {} : { outputFilePath }),
        ...(result.error === undefined ? {} : { error: result.error }),
      })

      const hasRemainingOpenTurn =
        fifoQueued && updatedTurns.some((turn) => turn.settledAt === undefined)
      const nextStatus: DelegationStatus = hasRemainingOpenTurn ? 'running' : 'idle'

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
      await this.emitDelegationEvent(updated, result.ok ? 'turn_settled' : 'failed', {
        turnIndex: targetTurnIndex,
        ok: result.ok,
        ...(result.aborted === undefined ? {} : { aborted: result.aborted }),
        outputPreview: preview,
        ...(outputFilePath === undefined ? {} : { outputFilePath }),
        ...(result.error === undefined ? {} : { error: result.error }),
      })
    })
  }

  private async handleProgress(delegationId: string, summary: string): Promise<void> {
    if (this.disposed || this.closingIds.has(delegationId) || summary.trim().length === 0) return
    const current = this.deps.repository.getDelegation(delegationId)
    if (current === undefined || current.status === 'closed' || current.status === 'cancelled') {
      return
    }
    await this.emitDelegationEvent(current, 'progress', {
      turnIndex:
        current.turns.length > 0 ? current.turns[current.turns.length - 1]?.turnIndex : undefined,
      outputPreview: truncatePreview(summary, MAX_PROMPT_PREVIEW_CHARS).preview,
    })
  }

  private async handleProcessExit(
    delegationId: string,
    code: number | null,
    signal: string | null,
    stderrTail: string,
  ): Promise<void> {
    if (this.disposed || this.closingIds.has(delegationId)) return
    await this.withDelegationLock(delegationId, async () => {
      this.handles.delete(delegationId)
      const current = this.deps.repository.getDelegation(delegationId)
      if (current === undefined) return
      if (current.status === 'closed' || current.status === 'cancelled') return

      const nowIso = new Date(this.clock.now()).toISOString()
      const detail = stderrTail.trim()
      const errorMessage = `Subagent process exited unexpectedly (code=${code ?? 'null'}, signal=${signal ?? 'none'})${detail.length > 0 ? `: ${detail}` : ''}`
      const turns = this.markLatestOpenTurnFailed(current.turns, nowIso, errorMessage)
      const updated: DelegationRecord = {
        ...current,
        status: 'failed',
        turns,
        lastError: errorMessage,
        updatedAt: nowIso,
      }
      await this.deps.repository.putDelegation(updated)
      await this.emitDelegationEvent(updated, 'exited', {
        turnIndex: turns.length > 0 ? turns[turns.length - 1]?.turnIndex : undefined,
        ok: false,
        error: errorMessage,
      })
    })
  }

  private async emitDelegationEvent(
    record: DelegationRecord,
    type: 'turn_settled' | 'failed' | 'exited' | 'progress',
    details: {
      readonly turnIndex?: number | undefined
      readonly ok?: boolean | undefined
      readonly aborted?: boolean | undefined
      readonly outputPreview?: string | undefined
      readonly outputFilePath?: string | undefined
      readonly error?: string | undefined
    },
  ): Promise<void> {
    const groupSummary =
      record.groupId === undefined
        ? undefined
        : computeGroupSummary(
            this.deps.repository.listDelegations(),
            record.parentSessionId,
            record.groupId,
          )

    const payload: DelegationEventPayload = {
      delegationId: record.id,
      parentSessionId: record.parentSessionId,
      harness: record.harness,
      status: record.status,
      ...(record.groupId === undefined ? {} : { groupId: record.groupId }),
      ...(record.name === undefined ? {} : { name: record.name }),
      ...(details.turnIndex === undefined ? {} : { turnIndex: details.turnIndex }),
      ...(details.ok === undefined ? {} : { ok: details.ok }),
      ...(details.aborted === undefined ? {} : { aborted: details.aborted }),
      ...(details.outputPreview === undefined ? {} : { outputPreview: details.outputPreview }),
      ...(details.outputFilePath === undefined ? {} : { outputFilePath: details.outputFilePath }),
      ...(details.error === undefined ? {} : { error: details.error }),
      ...(groupSummary === undefined ? {} : { groupSummary }),
    }

    await this.deps.wakeupService.ingestContextEvent({
      source: `delegation:${record.id}`,
      type,
      payload,
    })
  }

  private settleTurns(
    turns: readonly DelegationTurnRecord[],
    settledAt: string,
    fifoQueued: boolean,
    outcome: {
      readonly ok: boolean
      readonly aborted?: boolean
      readonly outputPreview: string
      readonly outputFilePath?: string
      readonly error?: string
    },
  ): DelegationTurnRecord[] {
    if (turns.length === 0) {
      return [
        {
          turnIndex: 1,
          sentAt: settledAt,
          promptPreview: '',
          settledAt,
          ok: outcome.ok,
          outputPreview: outcome.outputPreview,
          ...(outcome.aborted === undefined ? {} : { aborted: outcome.aborted }),
          ...(outcome.outputFilePath === undefined
            ? {}
            : { outputFilePath: outcome.outputFilePath }),
          ...(outcome.error === undefined ? {} : { error: outcome.error }),
        },
      ]
    }

    const openIndexes: number[] = []
    for (let i = 0; i < turns.length; i++) {
      if (turns[i]?.settledAt === undefined) {
        openIndexes.push(i)
      }
    }

    const next = [...turns]
    if (fifoQueued && openIndexes.length > 0) {
      const targetIdx = openIndexes[0] as number
      const target = next[targetIdx]
      if (target !== undefined) {
        next[targetIdx] = {
          ...target,
          settledAt,
          ok: outcome.ok,
          outputPreview: outcome.outputPreview,
          ...(outcome.aborted === undefined ? {} : { aborted: outcome.aborted }),
          ...(outcome.outputFilePath === undefined
            ? {}
            : { outputFilePath: outcome.outputFilePath }),
          ...(outcome.error === undefined ? {} : { error: outcome.error }),
        }
      }
      return next
    }

    // Whole-drain settlement (Pi / DSH / final queued turn): coalesce any earlier open turns
    // and attach the authoritative output to the latest open turn (or final turn).
    const finalIdx = openIndexes[openIndexes.length - 1] ?? next.length - 1
    for (const idx of openIndexes) {
      if (idx === finalIdx) continue
      const earlier = next[idx]
      if (earlier !== undefined) {
        next[idx] = {
          ...earlier,
          settledAt,
          ok: outcome.ok,
          outputPreview: '(coalesced into subsequent settled turn)',
        }
      }
    }
    const last = next[finalIdx]
    if (last !== undefined) {
      next[finalIdx] = {
        ...last,
        settledAt,
        ok: outcome.ok,
        outputPreview: outcome.outputPreview,
        ...(outcome.aborted === undefined ? {} : { aborted: outcome.aborted }),
        ...(outcome.outputFilePath === undefined ? {} : { outputFilePath: outcome.outputFilePath }),
        ...(outcome.error === undefined ? {} : { error: outcome.error }),
      }
    }
    return next
  }

  private markLatestOpenTurnFailed(
    turns: readonly DelegationTurnRecord[],
    settledAt: string,
    error: string,
  ): DelegationTurnRecord[] {
    if (turns.length === 0) return [...turns]
    const lastIdx = turns.length - 1
    const last = turns[lastIdx]
    if (last === undefined || last.settledAt !== undefined) return [...turns]
    return [
      ...turns.slice(0, lastIdx),
      {
        ...last,
        settledAt,
        ok: false,
        error,
      },
    ]
  }

  private withDelegationLock<T>(delegationId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.mutations.get(delegationId) ?? Promise.resolve()
    const run = prev.then(fn, fn)
    const tracked = run.finally(() => {
      if (this.mutations.get(delegationId) === tracked) {
        this.mutations.delete(delegationId)
      }
    })
    this.mutations.set(delegationId, tracked)
    return run
  }
}
