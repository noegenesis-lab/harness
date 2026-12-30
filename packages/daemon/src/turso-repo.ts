import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import {
  type DelegationHarness,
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
import type { DaemonStore, DaemonTraceStore, StateImportSummary } from './storage-port.js'
import type {
  TraceEventInput,
  TraceEventRecord,
  TraceEventType,
  TraceQuery,
} from './trace-store.js'

type CollectionName = 'scripts' | 'streams' | 'rules' | 'staged' | 'delegations'

export interface LibSqlStatement {
  readonly sql: string
  readonly args?: ReadonlyArray<string | number | null>
}

export interface LibSqlResult {
  readonly rows: ReadonlyArray<Record<string, unknown>>
  readonly rowsAffected?: number
}

/**
 * Minimal structural subset of `@libsql/client`'s `Client`, keeping `@libsql/client`
 * an optional runtime dependency loaded only when `storage.kind === 'turso'`.
 */
export interface LibSqlClientLike {
  execute(stmt: string | LibSqlStatement): Promise<LibSqlResult>
  batch?(stmts: ReadonlyArray<LibSqlStatement>, mode?: 'write' | 'read'): Promise<unknown>
  close?(): void | Promise<void>
}

export interface TursoStoreOptions {
  readonly url: string
  readonly authToken?: string
  /** Optional injected client for tests or custom libSQL transports. */
  readonly client?: LibSqlClientLike
}

const DEFAULT_TRACE_LIMIT = 200
const MAX_TRACE_LIMIT = 1_000

async function loadLibSqlClient(options: TursoStoreOptions): Promise<LibSqlClientLike> {
  if (options.client !== undefined) return options.client
  let mod: {
    createClient?: (config: { url: string; authToken?: string }) => LibSqlClientLike
  }
  try {
    // Variable specifier avoids requiring `@libsql/client` types at build time.
    const spec = '@libsql/client'
    mod = (await import(spec)) as typeof mod
  } catch (error: unknown) {
    throw new Error(
      `Turso storage backend requires "@libsql/client" to be installed (${error instanceof Error ? error.message : String(error)}). Install "@libsql/client" or switch to storage="sqlite".`,
    )
  }
  if (typeof mod.createClient !== 'function') {
    throw new Error('Loaded "@libsql/client" module does not export createClient()')
  }
  return mod.createClient({
    url: options.url,
    ...(options.authToken === undefined ? {} : { authToken: options.authToken }),
  })
}

/**
 * Optional Turso / libSQL-backed `DaemonStore` supporting both local `file:` databases
 * and remote Turso Cloud URLs (`libsql://...` / `https://...`).
 * Maintains an in-memory cache for synchronous `WakeupRepository` reads while serializing
 * all writes cleanly through libSQL.
 */
export class TursoWakeupRepository implements DaemonStore {
  readonly backend = 'turso' as const
  readonly traces: DaemonTraceStore

  private readonly scripts = new Map<string, ScriptRecord>()
  private readonly streams = new Map<string, StreamSourceRecord>()
  private readonly rules = new Map<string, RuleRecord>()
  private readonly staged = new Map<string, StagedContextRecord>()
  private readonly delegations = new Map<string, DelegationRecord>()
  private readonly traceCache: TraceEventRecord[] = []
  private readonly traceListeners = new Set<(event: TraceEventRecord) => void>()
  private nextTraceSeq = 1
  private writeChain: Promise<void> = Promise.resolve()
  private closed = false

  private constructor(private readonly client: LibSqlClientLike) {
    const self = this
    this.traces = {
      append(input: TraceEventInput): TraceEventRecord {
        return self.appendTrace(input)
      },
      list(query?: TraceQuery): TraceEventRecord[] {
        return self.listTraces(query)
      },
      subscribe(listener: (event: TraceEventRecord) => void): () => void {
        self.traceListeners.add(listener)
        return () => {
          self.traceListeners.delete(listener)
        }
      },
      async flush(): Promise<void> {
        await self.flush()
      },
    }
  }

  static async open(options: TursoStoreOptions): Promise<TursoWakeupRepository> {
    if (options.url.trim().length === 0) {
      throw new Error('Turso storage URL must be a non-empty string')
    }
    const client = await loadLibSqlClient(options)
    const repo = new TursoWakeupRepository(client)
    await repo.initSchema()
    await repo.hydrateAll()
    return repo
  }

  private async initSchema(): Promise<void> {
    await this.client.execute(`
      CREATE TABLE IF NOT EXISTS kv_records (
        collection TEXT NOT NULL,
        id TEXT NOT NULL,
        payload TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (collection, id)
      )
    `)
    await this.client.execute(`
      CREATE TABLE IF NOT EXISTS trace_events (
        seq INTEGER PRIMARY KEY,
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
      )
    `)
    await this.client.execute(
      'CREATE INDEX IF NOT EXISTS idx_trace_root_run ON trace_events(root_run_id, seq)',
    )
    await this.client.execute(
      'CREATE INDEX IF NOT EXISTS idx_trace_delegation ON trace_events(delegation_id, seq)',
    )
    await this.client.execute(
      'CREATE INDEX IF NOT EXISTS idx_trace_type ON trace_events(type, seq)',
    )
  }

  private async hydrateAll(): Promise<void> {
    const kvRes = await this.client.execute('SELECT collection, id, payload FROM kv_records')
    for (const row of kvRes.rows) {
      let parsed: unknown
      try {
        parsed = JSON.parse(String(row.payload))
      } catch {
        continue
      }
      try {
        switch (String(row.collection) as CollectionName) {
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
        // Skip corrupt row without blocking startup.
      }
    }

    const traceRes = await this.client.execute({
      sql: `
        SELECT seq, id, type, ts, root_run_id, delegation_id, parent_delegation_id,
               session_id, rule_id, harness, payload
        FROM trace_events
        ORDER BY seq DESC
        LIMIT ?
      `,
      args: [MAX_TRACE_LIMIT],
    })
    const rows = [...traceRes.rows].reverse()
    let maxSeq = 0
    for (const row of rows) {
      const seq = Number(row.seq)
      if (seq > maxSeq) maxSeq = seq
      let payload: Record<string, unknown> = {}
      try {
        const parsed: unknown = JSON.parse(String(row.payload ?? '{}'))
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
          payload = parsed as Record<string, unknown>
        }
      } catch {
        payload = {}
      }
      this.traceCache.push({
        seq,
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
      })
    }
    this.nextTraceSeq = maxSeq + 1
  }

  private enqueueWrite<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.writeChain.then(fn, fn)
    this.writeChain = run.then(
      () => {},
      () => {},
    )
    return run
  }

  async flush(): Promise<void> {
    await this.writeChain
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    await this.writeChain
    await this.client.close?.()
  }

  private putRow<T extends { readonly id: string }>(
    collection: CollectionName,
    cache: Map<string, T>,
    record: T,
    updatedAt: string,
  ): Promise<void> {
    return this.enqueueWrite(async () => {
      await this.client.execute({
        sql: `
          INSERT INTO kv_records (collection, id, payload, updated_at)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(collection, id) DO UPDATE SET
            payload = excluded.payload,
            updated_at = excluded.updated_at
        `,
        args: [collection, record.id, JSON.stringify(record), updatedAt],
      })
      cache.set(record.id, record)
    })
  }

  private deleteRow<T>(
    collection: CollectionName,
    cache: Map<string, T>,
    id: string,
  ): Promise<boolean> {
    return this.enqueueWrite(async () => {
      const res = await this.client.execute({
        sql: 'DELETE FROM kv_records WHERE collection = ? AND id = ?',
        args: [collection, id],
      })
      const existedInCache = cache.delete(id)
      return (res.rowsAffected ?? 0) > 0 || existedInCache
    })
  }

  private appendTrace(input: TraceEventInput): TraceEventRecord {
    const seq = this.nextTraceSeq++
    const id = `tr-${randomUUID().slice(0, 12)}`
    const ts = input.ts ?? new Date().toISOString()
    const payload = input.payload ?? {}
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
    this.traceCache.push(record)
    if (this.traceCache.length > MAX_TRACE_LIMIT) {
      this.traceCache.splice(0, this.traceCache.length - MAX_TRACE_LIMIT)
    }
    void this.enqueueWrite(async () => {
      await this.client.execute({
        sql: `
          INSERT INTO trace_events (
            seq, id, type, ts, root_run_id, delegation_id, parent_delegation_id,
            session_id, rule_id, harness, payload
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
        args: [
          seq,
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
        ],
      })
    }).catch(() => {})
    for (const listener of [...this.traceListeners]) {
      try {
        listener(record)
      } catch {
        // Isolate subscriber failures.
      }
    }
    return record
  }

  private listTraces(query: TraceQuery = {}): TraceEventRecord[] {
    const limit = Math.min(MAX_TRACE_LIMIT, Math.max(1, query.limit ?? DEFAULT_TRACE_LIMIT))
    return this.traceCache
      .filter((event) => {
        if (query.rootRunId !== undefined && event.rootRunId !== query.rootRunId) return false
        if (query.delegationId !== undefined && event.delegationId !== query.delegationId) {
          return false
        }
        if (query.sessionId !== undefined && event.sessionId !== query.sessionId) return false
        if (query.type !== undefined && event.type !== query.type) return false
        if (query.afterSeq !== undefined && event.seq <= query.afterSeq) return false
        return true
      })
      .slice(0, limit)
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

    const stmts: LibSqlStatement[] = []
    const pushUpsert = (
      collection: CollectionName,
      id: string,
      value: unknown,
      updatedAt: string,
    ) => {
      stmts.push({
        sql: `
          INSERT INTO kv_records (collection, id, payload, updated_at)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(collection, id) DO UPDATE SET
            payload = excluded.payload,
            updated_at = excluded.updated_at
        `,
        args: [collection, id, JSON.stringify(value), updatedAt],
      })
    }
    for (const s of scripts) pushUpsert('scripts', s.id, s, s.updatedAt)
    for (const s of streams) pushUpsert('streams', s.id, s, s.updatedAt)
    for (const r of rules) pushUpsert('rules', r.id, r, r.updatedAt)
    for (const st of staged) pushUpsert('staged', st.id, st, st.createdAt)
    for (const d of delegations) pushUpsert('delegations', d.id, d, d.updatedAt)

    await this.enqueueWrite(async () => {
      if (stmts.length > 0) {
        if (typeof this.client.batch === 'function') {
          await this.client.batch(stmts, 'write')
        } else {
          for (const stmt of stmts) {
            await this.client.execute(stmt)
          }
        }
      }
      for (const s of scripts) this.scripts.set(s.id, s)
      for (const s of streams) this.streams.set(s.id, s)
      for (const r of rules) this.rules.set(r.id, r)
      for (const st of staged) this.staged.set(st.id, st)
      for (const d of delegations) this.delegations.set(d.id, d)
    })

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
  putScript(record: ScriptRecord): Promise<void> {
    return this.putRow('scripts', this.scripts, record, record.updatedAt)
  }
  deleteScript(id: string): Promise<boolean> {
    return this.deleteRow('scripts', this.scripts, id)
  }

  // ---- Stream Sources ----
  listStreamSources(): StreamSourceRecord[] {
    return [...this.streams.values()]
  }
  getStreamSource(id: string): StreamSourceRecord | undefined {
    return this.streams.get(id)
  }
  putStreamSource(record: StreamSourceRecord): Promise<void> {
    return this.putRow('streams', this.streams, record, record.updatedAt)
  }
  deleteStreamSource(id: string): Promise<boolean> {
    return this.deleteRow('streams', this.streams, id)
  }

  // ---- Rules ----
  listRules(): RuleRecord[] {
    return [...this.rules.values()]
  }
  getRule(id: string): RuleRecord | undefined {
    return this.rules.get(id)
  }
  putRule(record: RuleRecord): Promise<void> {
    return this.putRow('rules', this.rules, record, record.updatedAt)
  }
  deleteRule(id: string): Promise<boolean> {
    return this.deleteRow('rules', this.rules, id)
  }

  // ---- Staged Contexts ----
  listStagedContexts(scopeKey?: string): StagedContextRecord[] {
    const all = [...this.staged.values()]
    return scopeKey === undefined ? all : all.filter((s) => s.scopeKey === scopeKey)
  }
  putStagedContext(record: StagedContextRecord): Promise<void> {
    return this.putRow('staged', this.staged, record, record.createdAt)
  }
  deleteStagedContexts(ids: readonly string[]): Promise<void> {
    if (ids.length === 0) return Promise.resolve()
    return this.enqueueWrite(async () => {
      const stmts: LibSqlStatement[] = ids.map((id) => ({
        sql: 'DELETE FROM kv_records WHERE collection = ? AND id = ?',
        args: ['staged', id],
      }))
      if (typeof this.client.batch === 'function') {
        await this.client.batch(stmts, 'write')
      } else {
        for (const stmt of stmts) {
          await this.client.execute(stmt)
        }
      }
      for (const id of ids) {
        this.staged.delete(id)
      }
    })
  }

  // ---- Delegations ----
  listDelegations(): DelegationRecord[] {
    return [...this.delegations.values()]
  }
  getDelegation(id: string): DelegationRecord | undefined {
    return this.delegations.get(id)
  }
  putDelegation(record: DelegationRecord): Promise<void> {
    return this.putRow('delegations', this.delegations, record, record.updatedAt)
  }
  deleteDelegation(id: string): Promise<boolean> {
    return this.deleteRow('delegations', this.delegations, id)
  }
}
