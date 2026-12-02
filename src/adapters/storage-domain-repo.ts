import {
  ruleRecordValidator,
  scriptRecordValidator,
  stagedContextRecordValidator,
  streamSourceRecordValidator,
} from '../domain/schema.ts'
import type {
  RuleRecord,
  ScriptRecord,
  StagedContextRecord,
  StreamSourceRecord,
} from '../domain/types.ts'
import type { WakeupRepository } from '../services/ports.ts'
import type { DshDomainSpec, DshStorageDomainHandle } from './dsh-host-types.ts'

export const WAKEUP_DOMAIN_SPEC: DshDomainSpec = {
  name: 'noema_wakeup',
  version: 1,
  tables: {
    scripts: { valueSchema: scriptRecordValidator },
    stream_sources: { valueSchema: streamSourceRecordValidator },
    rules: { valueSchema: ruleRecordValidator },
    staged_contexts: { valueSchema: stagedContextRecordValidator },
  },
}

/** Durable repository backed by DSH `ctx.storageDomain`. */
export class StorageDomainWakeupRepository implements WakeupRepository {
  constructor(private readonly domain: DshStorageDomainHandle) {}

  listScripts(): ScriptRecord[] {
    return [...this.domain.table<ScriptRecord>('scripts').entries()].map(([, v]) => v)
  }

  getScript(id: string): ScriptRecord | undefined {
    return this.domain.table<ScriptRecord>('scripts').get(id)
  }

  putScript(record: ScriptRecord): Promise<void> {
    return this.domain.table<ScriptRecord>('scripts').put(record.id, record)
  }

  deleteScript(id: string): Promise<boolean> {
    return this.domain.table<ScriptRecord>('scripts').delete(id)
  }

  listStreamSources(): StreamSourceRecord[] {
    return [...this.domain.table<StreamSourceRecord>('stream_sources').entries()].map(([, v]) => v)
  }

  getStreamSource(id: string): StreamSourceRecord | undefined {
    return this.domain.table<StreamSourceRecord>('stream_sources').get(id)
  }

  putStreamSource(record: StreamSourceRecord): Promise<void> {
    return this.domain.table<StreamSourceRecord>('stream_sources').put(record.id, record)
  }

  deleteStreamSource(id: string): Promise<boolean> {
    return this.domain.table<StreamSourceRecord>('stream_sources').delete(id)
  }

  listRules(): RuleRecord[] {
    return [...this.domain.table<RuleRecord>('rules').entries()].map(([, v]) => v)
  }

  getRule(id: string): RuleRecord | undefined {
    return this.domain.table<RuleRecord>('rules').get(id)
  }

  putRule(record: RuleRecord): Promise<void> {
    return this.domain.table<RuleRecord>('rules').put(record.id, record)
  }

  deleteRule(id: string): Promise<boolean> {
    return this.domain.table<RuleRecord>('rules').delete(id)
  }

  listStagedContexts(scopeKey?: string): StagedContextRecord[] {
    const all = [...this.domain.table<StagedContextRecord>('staged_contexts').entries()].map(
      ([, v]) => v,
    )
    const filtered = scopeKey === undefined ? all : all.filter((item) => item.scopeKey === scopeKey)
    return filtered.sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  }

  putStagedContext(record: StagedContextRecord): Promise<void> {
    return this.domain.table<StagedContextRecord>('staged_contexts').put(record.id, record)
  }

  async deleteStagedContexts(ids: readonly string[]): Promise<void> {
    const table = this.domain.table<StagedContextRecord>('staged_contexts')
    if (table.deleteMany !== undefined) {
      await table.deleteMany(ids)
      return
    }
    for (const id of ids) {
      await table.delete(id)
    }
  }
}

/** Pure in-memory repository for unit tests and storage-less profiles. */
export class InMemoryWakeupRepository implements WakeupRepository {
  private readonly scripts = new Map<string, ScriptRecord>()
  private readonly streams = new Map<string, StreamSourceRecord>()
  private readonly rules = new Map<string, RuleRecord>()
  private readonly staged = new Map<string, StagedContextRecord>()

  listScripts(): ScriptRecord[] {
    return [...this.scripts.values()]
  }

  getScript(id: string): ScriptRecord | undefined {
    return this.scripts.get(id)
  }

  async putScript(record: ScriptRecord): Promise<void> {
    this.scripts.set(record.id, record)
  }

  async deleteScript(id: string): Promise<boolean> {
    return this.scripts.delete(id)
  }

  listStreamSources(): StreamSourceRecord[] {
    return [...this.streams.values()]
  }

  getStreamSource(id: string): StreamSourceRecord | undefined {
    return this.streams.get(id)
  }

  async putStreamSource(record: StreamSourceRecord): Promise<void> {
    this.streams.set(record.id, record)
  }

  async deleteStreamSource(id: string): Promise<boolean> {
    return this.streams.delete(id)
  }

  listRules(): RuleRecord[] {
    return [...this.rules.values()]
  }

  getRule(id: string): RuleRecord | undefined {
    return this.rules.get(id)
  }

  async putRule(record: RuleRecord): Promise<void> {
    this.rules.set(record.id, record)
  }

  async deleteRule(id: string): Promise<boolean> {
    return this.rules.delete(id)
  }

  listStagedContexts(scopeKey?: string): StagedContextRecord[] {
    const items = [...this.staged.values()]
    const filtered =
      scopeKey === undefined ? items : items.filter((item) => item.scopeKey === scopeKey)
    return filtered.sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  }

  async putStagedContext(record: StagedContextRecord): Promise<void> {
    this.staged.set(record.id, record)
  }

  async deleteStagedContexts(ids: readonly string[]): Promise<void> {
    for (const id of ids) {
      this.staged.delete(id)
    }
  }
}
