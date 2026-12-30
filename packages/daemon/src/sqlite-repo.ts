import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import {
  type DelegationRecord,
  parseDelegationRecord,
  parseRuleRecord,
  parseScriptRecord,
  parseStagedContextRecord,
  parseStreamSourceRecord,
  type RuleRecord,
  type ScriptRecord,
  type StagedContextRecord,
  type StreamSourceRecord,
} from '@noegenesis/harness-core'
import type { DaemonStore, StateImportSummary } from './storage-port.js'
import { TraceEventStore } from './trace-store.js'

type CollectionName = 'scripts' | 'streams' | 'rules' | 'staged' | 'delegations'

/**
 * Default SQLite-backed `DaemonStore` using Node's built-in `node:sqlite` (`DatabaseSync`)
 * with WAL journaling, in-memory synchronous reads, and atomic per-row upserts.
 */
export class SqliteWakeupRepository implements DaemonStore {
  readonly backend = 'sqlite' as const
  readonly db: DatabaseSync
  readonly traces: TraceEventStore

  private readonly upsertStmt: StatementSync
  private readonly deleteStmt: StatementSync
  private readonly scripts = new Map<string, ScriptRecord>()
  private readonly streams = new Map<string, StreamSourceRecord>()
  private readonly rules = new Map<string, RuleRecord>()
  private readonly staged = new Map<string, StagedContextRecord>()
  private readonly delegations = new Map<string, DelegationRecord>()
  private closed = false

  constructor(readonly dbPath: string) {
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 })
    }
    this.db = new DatabaseSync(dbPath)
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS kv_records (
        collection TEXT NOT NULL,
        id TEXT NOT NULL,
        payload TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (collection, id)
      );
    `)
    this.upsertStmt = this.db.prepare(`
      INSERT INTO kv_records (collection, id, payload, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(collection, id) DO UPDATE SET
        payload = excluded.payload,
        updated_at = excluded.updated_at
    `)
    this.deleteStmt = this.db.prepare(`
      DELETE FROM kv_records WHERE collection = ? AND id = ?
    `)
    this.traces = new TraceEventStore(this.db)
    this.hydrateAll()
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }

  private hydrateAll(): void {
    const stmt = this.db.prepare('SELECT collection, id, payload FROM kv_records')
    const rows = stmt.all() as Array<{ collection: string; id: string; payload: string }>
    for (const row of rows) {
      let parsed: unknown
      try {
        parsed = JSON.parse(row.payload)
      } catch {
        continue
      }
      try {
        switch (row.collection as CollectionName) {
          case 'scripts': {
            const rec = parseScriptRecord(parsed)
            this.scripts.set(rec.id, rec)
            break
          }
          case 'streams': {
            const rec = parseStreamSourceRecord(parsed)
            this.streams.set(rec.id, rec)
            break
          }
          case 'rules': {
            const rec = parseRuleRecord(parsed)
            this.rules.set(rec.id, rec)
            break
          }
          case 'staged': {
            const rec = parseStagedContextRecord(parsed)
            this.staged.set(rec.id, rec)
            break
          }
          case 'delegations': {
            const rec = parseDelegationRecord(parsed)
            this.delegations.set(rec.id, rec)
            break
          }
        }
      } catch {
        // Skip corrupt legacy row without crashing daemon boot.
      }
    }
  }

  private putRow<T extends { readonly id: string }>(
    collection: CollectionName,
    cache: Map<string, T>,
    record: T,
    updatedAt: string,
  ): void {
    this.upsertStmt.run(collection, record.id, JSON.stringify(record), updatedAt)
    cache.set(record.id, record)
  }

  private deleteRow<T>(collection: CollectionName, cache: Map<string, T>, id: string): boolean {
    const info = this.deleteStmt.run(collection, id)
    const existedInCache = cache.delete(id)
    return Number(info.changes) > 0 || existedInCache
  }

  async importFromStateJson(stateFilePath: string): Promise<StateImportSummary> {
    if (!existsSync(stateFilePath)) {
      throw new Error(`State file not found: "${stateFilePath}"`)
    }
    const raw = JSON.parse(readFileSync(stateFilePath, 'utf8')) as Record<string, unknown>
    const toValues = (bucket: unknown): unknown[] => {
      if (Array.isArray(bucket)) return bucket
      if (typeof bucket === 'object' && bucket !== null) return Object.values(bucket)
      return []
    }

    const scripts = toValues(raw.scripts).map((item) => parseScriptRecord(item))
    const streams = toValues(raw.streams).map((item) => parseStreamSourceRecord(item))
    const rules = toValues(raw.rules).map((item) => parseRuleRecord(item))
    const staged = toValues(raw.staged).map((item) => parseStagedContextRecord(item))
    const delegations = toValues(raw.delegations).map((item) => parseDelegationRecord(item))

    this.db.exec('BEGIN')
    try {
      for (const s of scripts) {
        this.putRow('scripts', this.scripts, s, s.updatedAt)
      }
      for (const s of streams) {
        this.putRow('streams', this.streams, s, s.updatedAt)
      }
      for (const r of rules) {
        this.putRow('rules', this.rules, r, r.updatedAt)
      }
      for (const st of staged) {
        this.putRow('staged', this.staged, st, st.createdAt)
      }
      for (const d of delegations) {
        this.putRow('delegations', this.delegations, d, d.updatedAt)
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }

    return {
      scripts: scripts.length,
      streams: streams.length,
      rules: rules.length,
      staged: staged.length,
      delegations: delegations.length,
    }
  }

  // ---- Scripts ----
  listScripts(): ScriptRecord[] {
    return [...this.scripts.values()]
  }
  getScript(id: string): ScriptRecord | undefined {
    return this.scripts.get(id)
  }
  async putScript(record: ScriptRecord): Promise<void> {
    this.putRow('scripts', this.scripts, record, record.updatedAt)
  }
  async deleteScript(id: string): Promise<boolean> {
    return this.deleteRow('scripts', this.scripts, id)
  }

  // ---- Stream Sources ----
  listStreamSources(): StreamSourceRecord[] {
    return [...this.streams.values()]
  }
  getStreamSource(id: string): StreamSourceRecord | undefined {
    return this.streams.get(id)
  }
  async putStreamSource(record: StreamSourceRecord): Promise<void> {
    this.putRow('streams', this.streams, record, record.updatedAt)
  }
  async deleteStreamSource(id: string): Promise<boolean> {
    return this.deleteRow('streams', this.streams, id)
  }

  // ---- Rules ----
  listRules(): RuleRecord[] {
    return [...this.rules.values()]
  }
  getRule(id: string): RuleRecord | undefined {
    return this.rules.get(id)
  }
  async putRule(record: RuleRecord): Promise<void> {
    this.putRow('rules', this.rules, record, record.updatedAt)
  }
  async deleteRule(id: string): Promise<boolean> {
    return this.deleteRow('rules', this.rules, id)
  }

  // ---- Staged Contexts ----
  listStagedContexts(scopeKey?: string): StagedContextRecord[] {
    const all = [...this.staged.values()]
    return scopeKey === undefined ? all : all.filter((s) => s.scopeKey === scopeKey)
  }
  async putStagedContext(record: StagedContextRecord): Promise<void> {
    this.putRow('staged', this.staged, record, record.createdAt)
  }
  async deleteStagedContexts(ids: readonly string[]): Promise<void> {
    if (ids.length === 0) return
    this.db.exec('BEGIN')
    try {
      for (const id of ids) {
        this.deleteStmt.run('staged', id)
        this.staged.delete(id)
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  // ---- Delegations ----
  listDelegations(): DelegationRecord[] {
    return [...this.delegations.values()]
  }
  getDelegation(id: string): DelegationRecord | undefined {
    return this.delegations.get(id)
  }
  async putDelegation(record: DelegationRecord): Promise<void> {
    this.putRow('delegations', this.delegations, record, record.updatedAt)
  }
  async deleteDelegation(id: string): Promise<boolean> {
    return this.deleteRow('delegations', this.delegations, id)
  }
}
