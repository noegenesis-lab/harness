import type {
  DelegationRecord,
  RuleRecord,
  ScriptRecord,
  StagedContextRecord,
  StreamSourceRecord,
} from '../../domain/types.js'
import type { WakeupRepository } from '../../services/ports.js'

/** Pure in-memory repository for unit tests and ephemeral hosts. */
export class InMemoryWakeupRepository implements WakeupRepository {
  private readonly scripts = new Map<string, ScriptRecord>()
  private readonly streams = new Map<string, StreamSourceRecord>()
  private readonly rules = new Map<string, RuleRecord>()
  private readonly staged = new Map<string, StagedContextRecord>()
  private readonly delegations = new Map<string, DelegationRecord>()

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

  listDelegations(): DelegationRecord[] {
    return [...this.delegations.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  }

  getDelegation(id: string): DelegationRecord | undefined {
    return this.delegations.get(id)
  }

  async putDelegation(record: DelegationRecord): Promise<void> {
    this.delegations.set(record.id, record)
  }

  async deleteDelegation(id: string): Promise<boolean> {
    return this.delegations.delete(id)
  }
}
