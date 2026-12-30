import { randomUUID } from 'node:crypto'
import type { DatabaseSync, StatementSync } from 'node:sqlite'
import type { DelegationHarness } from '@noegenesis/harness-core'

export type TraceEventType = 'spawn' | 'send' | 'message' | 'turn_settled' | 'wakeup' | 'error'

export interface TraceEventInput {
  readonly type: TraceEventType
  readonly ts?: string
  readonly rootRunId?: string
  readonly delegationId?: string
  readonly parentDelegationId?: string
  readonly sessionId?: string
  readonly ruleId?: string
  readonly harness?: DelegationHarness
  readonly payload?: Readonly<Record<string, unknown>>
}

export interface TraceEventRecord {
  readonly seq: number
  readonly id: string
  readonly type: TraceEventType
  readonly ts: string
  readonly rootRunId?: string
  readonly delegationId?: string
  readonly parentDelegationId?: string
  readonly sessionId?: string
  readonly ruleId?: string
  readonly harness?: DelegationHarness
  readonly payload: Readonly<Record<string, unknown>>
}

export interface TraceQuery {
  readonly rootRunId?: string
  readonly delegationId?: string
  readonly sessionId?: string
  readonly type?: TraceEventType
  readonly afterSeq?: number
  readonly limit?: number
}

type TraceListener = (event: TraceEventRecord) => void

const DEFAULT_TRACE_LIMIT = 200
const MAX_TRACE_LIMIT = 1_000

/**
 * Append-only SQLite event log backing timeline replay, DAG inspection, and live SSE fan-out.
 */
export class TraceEventStore {
  private readonly insertStmt: StatementSync
  private readonly listeners = new Set<TraceListener>()

  constructor(private readonly db: DatabaseSync) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS trace_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL,
        type TEXT NOT NULL,
        ts TEXT NOT NULL,
        root_run_id TEXT,
        delegation_id TEXT,
        parent_delegation_id TEXT,
        session_id TEXT,
        rule_id TEXT,
        harness TEXT,
        payload TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_trace_root_run ON trace_events(root_run_id, seq);
      CREATE INDEX IF NOT EXISTS idx_trace_delegation ON trace_events(delegation_id, seq);
      CREATE INDEX IF NOT EXISTS idx_trace_type ON trace_events(type, seq);
    `)
    this.insertStmt = this.db.prepare(`
      INSERT INTO trace_events (
        id, type, ts, root_run_id, delegation_id, parent_delegation_id,
        session_id, rule_id, harness, payload
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
  }

  append(input: TraceEventInput): TraceEventRecord {
    const id = `tr-${randomUUID().slice(0, 12)}`
    const ts = input.ts ?? new Date().toISOString()
    const payload = input.payload ?? {}
    const info = this.insertStmt.run(
      id,
      input.type,
      ts,
      input.rootRunId ?? null,
      input.delegationId ?? null,
      input.parentDelegationId ?? null,
      input.sessionId ?? null,
      input.ruleId ?? null,
      input.harness ?? null,
      JSON.stringify(payload),
    )
    const seq = Number(info.lastInsertRowid)
    const record: TraceEventRecord = {
      seq,
      id,
      type: input.type,
      ts,
      payload,
      ...(input.rootRunId === undefined ? {} : { rootRunId: input.rootRunId }),
      ...(input.delegationId === undefined ? {} : { delegationId: input.delegationId }),
      ...(input.parentDelegationId === undefined
        ? {}
        : { parentDelegationId: input.parentDelegationId }),
      ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
      ...(input.ruleId === undefined ? {} : { ruleId: input.ruleId }),
      ...(input.harness === undefined ? {} : { harness: input.harness }),
    }
    for (const listener of [...this.listeners]) {
      try {
        listener(record)
      } catch {
        // Isolate subscriber failures so persistence and other SSE clients stay healthy.
      }
    }
    return record
  }

  list(query: TraceQuery = {}): TraceEventRecord[] {
    const conditions: string[] = []
    const params: Array<string | number> = []

    if (query.rootRunId !== undefined) {
      conditions.push('root_run_id = ?')
      params.push(query.rootRunId)
    }
    if (query.delegationId !== undefined) {
      conditions.push('delegation_id = ?')
      params.push(query.delegationId)
    }
    if (query.sessionId !== undefined) {
      conditions.push('session_id = ?')
      params.push(query.sessionId)
    }
    if (query.type !== undefined) {
      conditions.push('type = ?')
      params.push(query.type)
    }
    if (query.afterSeq !== undefined) {
      conditions.push('seq > ?')
      params.push(query.afterSeq)
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
    const limit = Math.min(MAX_TRACE_LIMIT, Math.max(1, query.limit ?? DEFAULT_TRACE_LIMIT))
    params.push(limit)

    const stmt = this.db.prepare(`
      SELECT seq, id, type, ts, root_run_id, delegation_id, parent_delegation_id,
             session_id, rule_id, harness, payload
      FROM trace_events
      ${whereClause}
      ORDER BY seq ASC
      LIMIT ?
    `)
    const rows = stmt.all(...params) as Array<Record<string, unknown>>
    return rows.map((row) => {
      let payload: Record<string, unknown> = {}
      try {
        const parsed: unknown = JSON.parse(String(row.payload ?? '{}'))
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
          payload = parsed as Record<string, unknown>
        }
      } catch {
        payload = {}
      }
      return {
        seq: Number(row.seq),
        id: String(row.id),
        type: String(row.type) as TraceEventType,
        ts: String(row.ts),
        payload,
        ...(typeof row.root_run_id === 'string' ? { rootRunId: row.root_run_id } : {}),
        ...(typeof row.delegation_id === 'string' ? { delegationId: row.delegation_id } : {}),
        ...(typeof row.parent_delegation_id === 'string'
          ? { parentDelegationId: row.parent_delegation_id }
          : {}),
        ...(typeof row.session_id === 'string' ? { sessionId: row.session_id } : {}),
        ...(typeof row.rule_id === 'string' ? { ruleId: row.rule_id } : {}),
        ...(typeof row.harness === 'string' ? { harness: row.harness as DelegationHarness } : {}),
      }
    })
  }

  subscribe(listener: TraceListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
}
