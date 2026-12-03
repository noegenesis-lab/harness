import {
  type DelegationRecord,
  delegationRecordValidator,
  type RuleRecord,
  ruleRecordValidator,
  type ScriptRecord,
  type StagedContextRecord,
  type StreamSourceRecord,
  scriptRecordValidator,
  stagedContextRecordValidator,
  streamSourceRecordValidator,
  type WakeupRepository,
} from '@noegenesis/harness-core'
import type { DshDomainSpec, DshStorageDomainHandle } from './dsh-host-types.js'

export const WAKEUP_DOMAIN_SPEC: DshDomainSpec = {
  name: 'noema_wakeup',
  version: 1,
  tables: {
    scripts: { valueSchema: scriptRecordValidator },
    stream_sources: { valueSchema: streamSourceRecordValidator },
    rules: { valueSchema: ruleRecordValidator },
    staged_contexts: { valueSchema: stagedContextRecordValidator },
    delegations: { valueSchema: delegationRecordValidator },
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

  listDelegations(): DelegationRecord[] {
    return [...this.domain.table<DelegationRecord>('delegations').entries()]
      .map(([, v]) => v)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  }

  getDelegation(id: string): DelegationRecord | undefined {
    return this.domain.table<DelegationRecord>('delegations').get(id)
  }

  putDelegation(record: DelegationRecord): Promise<void> {
    return this.domain.table<DelegationRecord>('delegations').put(record.id, record)
  }

  deleteDelegation(id: string): Promise<boolean> {
    return this.domain.table<DelegationRecord>('delegations').delete(id)
  }
}
