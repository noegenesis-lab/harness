import type { ContextEventInput, StreamSourceRecord } from '../domain/types.js'
import type { Clock, Logger, StreamProcessFactory, StreamProcessHandle } from './ports.js'

export type StreamRuntimeState = 'stopped' | 'running' | 'restarting' | 'error'

export interface StreamSourceStatus {
  readonly id: string
  readonly state: StreamRuntimeState
  readonly pid?: number
  readonly startedAt?: string
  readonly lastEventAt?: string
  readonly eventCount: number
  readonly restartCount: number
  readonly lastExitCode?: number | null
  readonly lastError?: string
  readonly lastStderr?: string
}

interface ManagedStreamEntry {
  record: StreamSourceRecord
  handle: StreamProcessHandle | undefined
  restartTimer: ReturnType<typeof setTimeout> | undefined
  stopping: boolean
  state: StreamRuntimeState
  startedAtMs: number | undefined
  startedAt: string | undefined
  lastEventAt: string | undefined
  eventCount: number
  restartCount: number
  currentDelayMs: number
  lastExitCode: number | null | undefined
  lastError: string | undefined
  lastStderr: string | undefined
}

const DEFAULT_INITIAL_RESTART_DELAY_MS = 1_000
const DEFAULT_MAX_RESTART_DELAY_MS = 30_000
const HEALTHY_UPTIME_RESET_MS = 5_000
const MAX_STDERR_CHARS = 1_000

function extractNdjsonMeta(payload: unknown): { type?: string; dedupeKey?: string } {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return {}
  }
  const obj = payload as Record<string, unknown>
  const type = typeof obj.type === 'string' && obj.type.length > 0 ? obj.type : undefined
  const dedupeKey =
    typeof obj.eventId === 'string' && obj.eventId.length > 0
      ? obj.eventId
      : typeof obj.event_id === 'string' && obj.event_id.length > 0
        ? obj.event_id
        : typeof obj.id === 'string' && obj.id.length > 0
          ? obj.id
          : undefined
  return {
    ...(type === undefined ? {} : { type }),
    ...(dedupeKey === undefined ? {} : { dedupeKey }),
  }
}

/**
 * Supervises generic foreground CLI streams (`ndjson` or `line` stdout) and forwards
 * parsed records strictly into the non-waking `onEvent` context ingress callback.
 */
export class StreamSourceManager {
  private readonly entries = new Map<string, ManagedStreamEntry>()
  private readonly opsById = new Map<string, Promise<void>>()
  private disposed = false

  constructor(
    private readonly factory: StreamProcessFactory,
    private readonly onEvent: (event: ContextEventInput) => void | Promise<void>,
    private readonly clock: Clock,
    private readonly logger: Logger,
  ) {}

  private serializeById(id: string, fn: () => Promise<void>): Promise<void> {
    const prev = this.opsById.get(id) ?? Promise.resolve()
    const next = prev.then(fn, fn)
    const tracked = next.finally(() => {
      if (this.opsById.get(id) === tracked) {
        this.opsById.delete(id)
      }
    })
    this.opsById.set(id, tracked)
    return tracked
  }

  sync(record: StreamSourceRecord): Promise<void> {
    return this.serializeById(record.id, async () => {
      if (this.disposed) return
      await this.stopEntry(record.id)
      if (record.enabled && !this.disposed) {
        this.startEntry(record)
      }
    })
  }

  stop(id: string): Promise<void> {
    return this.serializeById(id, () => this.stopEntry(id))
  }

  private async stopEntry(id: string): Promise<void> {
    const entry = this.entries.get(id)
    if (entry === undefined) return
    entry.stopping = true
    if (entry.restartTimer !== undefined) {
      clearTimeout(entry.restartTimer)
      entry.restartTimer = undefined
    }
    const handle = entry.handle
    entry.handle = undefined
    entry.state = 'stopped'
    this.entries.delete(id)
    if (handle !== undefined) {
      try {
        await handle.stop()
      } catch (error: unknown) {
        this.logger.warn(`stream[${id}] stop failed: ${String(error)}`)
      }
    }
  }

  async stopAll(): Promise<void> {
    this.disposed = true
    const ids = new Set<string>([...this.entries.keys(), ...this.opsById.keys()])
    await Promise.all([...ids].map((id) => this.stop(id)))
  }

  getStatus(id: string): StreamSourceStatus {
    const entry = this.entries.get(id)
    if (entry === undefined) {
      return { id, state: 'stopped', eventCount: 0, restartCount: 0 }
    }
    return {
      id,
      state: entry.state,
      ...(entry.handle?.pid === undefined ? {} : { pid: entry.handle.pid }),
      ...(entry.startedAt === undefined ? {} : { startedAt: entry.startedAt }),
      ...(entry.lastEventAt === undefined ? {} : { lastEventAt: entry.lastEventAt }),
      eventCount: entry.eventCount,
      restartCount: entry.restartCount,
      ...(entry.lastExitCode === undefined ? {} : { lastExitCode: entry.lastExitCode }),
      ...(entry.lastError === undefined ? {} : { lastError: entry.lastError }),
      ...(entry.lastStderr === undefined ? {} : { lastStderr: entry.lastStderr }),
    }
  }

  private startEntry(record: StreamSourceRecord, existing?: ManagedStreamEntry): void {
    if (this.disposed) return
    const initialDelay = record.restartPolicy?.initialDelayMs ?? DEFAULT_INITIAL_RESTART_DELAY_MS
    const entry: ManagedStreamEntry = existing ?? {
      record,
      handle: undefined,
      restartTimer: undefined,
      stopping: false,
      state: 'running',
      startedAtMs: undefined,
      startedAt: undefined,
      lastEventAt: undefined,
      eventCount: 0,
      restartCount: 0,
      currentDelayMs: initialDelay,
      lastExitCode: undefined,
      lastError: undefined,
      lastStderr: undefined,
    }
    entry.record = record
    entry.stopping = false
    entry.state = 'running'
    entry.startedAtMs = this.clock.now()
    entry.startedAt = new Date(entry.startedAtMs).toISOString()
    entry.lastError = undefined
    this.entries.set(record.id, entry)

    try {
      entry.handle = this.factory.spawn({
        command: record.command,
        ...(record.cwd === undefined ? {} : { cwd: record.cwd }),
        ...(record.env === undefined ? {} : { env: record.env }),
        onLine: (line) => this.handleLine(entry, line),
        onStderr: (chunk) => {
          const combined = `${entry.lastStderr ?? ''}${chunk}`
          entry.lastStderr =
            combined.length > MAX_STDERR_CHARS ? combined.slice(-MAX_STDERR_CHARS) : combined
        },
        onExit: (code, signal) => this.handleExit(entry, code, signal),
      })
    } catch (error: unknown) {
      entry.state = 'error'
      entry.lastError = error instanceof Error ? error.message : String(error)
      this.logger.error(`stream[${record.id}] failed to spawn: ${entry.lastError}`)
      this.scheduleRestart(entry)
    }
  }

  private handleLine(entry: ManagedStreamEntry, rawLine: string): void {
    if (entry.stopping || this.disposed) return
    const trimmed = rawLine.trim()
    if (trimmed.length === 0) return

    const occurredAt = new Date(this.clock.now()).toISOString()
    if (entry.record.parseMode === 'line') {
      entry.eventCount += 1
      entry.lastEventAt = occurredAt
      void Promise.resolve(
        this.onEvent({
          source: entry.record.id,
          type: 'line',
          payload: rawLine,
          occurredAt,
        }),
      ).catch((error: unknown) => {
        this.logger.error(`stream[${entry.record.id}] ingest error: ${String(error)}`)
      })
      return
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      this.logger.warn(
        `stream[${entry.record.id}] ignored malformed NDJSON line: ${trimmed.slice(0, 120)}`,
      )
      return
    }

    const meta = extractNdjsonMeta(parsed)
    entry.eventCount += 1
    entry.lastEventAt = occurredAt
    void Promise.resolve(
      this.onEvent({
        source: entry.record.id,
        payload: parsed,
        occurredAt,
        ...(meta.type === undefined ? {} : { type: meta.type }),
        ...(meta.dedupeKey === undefined ? {} : { dedupeKey: meta.dedupeKey }),
      }),
    ).catch((error: unknown) => {
      this.logger.error(`stream[${entry.record.id}] ingest error: ${String(error)}`)
    })
  }

  private handleExit(entry: ManagedStreamEntry, code: number | null, signal: string | null): void {
    entry.handle = undefined
    entry.lastExitCode = code
    if (entry.stopping || this.disposed) {
      entry.state = 'stopped'
      return
    }

    const uptimeMs =
      entry.startedAtMs === undefined ? 0 : Math.max(0, this.clock.now() - entry.startedAtMs)
    if (uptimeMs >= HEALTHY_UPTIME_RESET_MS) {
      entry.currentDelayMs =
        entry.record.restartPolicy?.initialDelayMs ?? DEFAULT_INITIAL_RESTART_DELAY_MS
    }

    entry.lastError = `Exited unexpectedly (code=${code ?? 'null'}, signal=${signal ?? 'none'})`
    this.scheduleRestart(entry)
  }

  private scheduleRestart(entry: ManagedStreamEntry): void {
    const policy = entry.record.restartPolicy
    if (entry.stopping || this.disposed || policy?.enabled === false) {
      entry.state = 'error'
      return
    }

    const delayMs = entry.currentDelayMs
    const maxDelayMs = policy?.maxDelayMs ?? DEFAULT_MAX_RESTART_DELAY_MS
    entry.currentDelayMs = Math.min(maxDelayMs, Math.max(delayMs * 2, 1_000))
    entry.restartCount += 1
    entry.state = 'restarting'

    entry.restartTimer = setTimeout(() => {
      entry.restartTimer = undefined
      if (!entry.stopping && !this.disposed) {
        this.startEntry(entry.record, entry)
      }
    }, delayMs)
    entry.restartTimer.unref?.()
  }
}
