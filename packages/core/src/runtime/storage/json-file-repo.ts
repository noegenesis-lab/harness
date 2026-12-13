import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import {
  parseDelegationRecord,
  parseRuleRecord,
  parseScriptRecord,
  parseStagedContextRecord,
  parseStreamSourceRecord,
} from '../../domain/schema.js'
import type {
  DelegationRecord,
  RuleRecord,
  ScriptRecord,
  StagedContextRecord,
  StreamSourceRecord,
} from '../../domain/types.js'
import type { WakeupRepository } from '../../services/ports.js'

interface PersistedSnapshot {
  readonly version: 1
  readonly scripts: Record<string, ScriptRecord>
  readonly streamSources: Record<string, StreamSourceRecord>
  readonly rules: Record<string, RuleRecord>
  readonly stagedContexts: Record<string, StagedContextRecord>
  readonly delegations?: Record<string, DelegationRecord>
}

/**
 * Atomic JSON-file WakeupRepository for hosts without a built-in KV storage service
 * (such as Pi Agent or standalone MCP/CLI runtimes).
 * Reads are synchronous from validated in-memory maps; writes serialize and persist
 * via write-to-temp + atomic rename.
 */
export class JsonFileWakeupRepository implements WakeupRepository {
  private readonly scripts = new Map<string, ScriptRecord>()
  private readonly streams = new Map<string, StreamSourceRecord>()
  private readonly rules = new Map<string, RuleRecord>()
  private readonly staged = new Map<string, StagedContextRecord>()
  private readonly delegations = new Map<string, DelegationRecord>()
  private writeChain: Promise<void> = Promise.resolve()
  private tmpSeq = 0

  private constructor(private readonly filePath: string) {}

  static async open(filePath: string): Promise<JsonFileWakeupRepository> {
    const repo = new JsonFileWakeupRepository(filePath)
    await repo.load()
    return repo
  }

  private async load(): Promise<void> {
    let raw: string
    try {
      raw = await readFile(this.filePath, 'utf8')
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return
      }
      throw error
    }

    const parsed = JSON.parse(raw) as Partial<PersistedSnapshot>
    for (const value of Object.values(parsed.scripts ?? {})) {
      const record = parseScriptRecord(value)
      this.scripts.set(record.id, record)
    }
    for (const value of Object.values(parsed.streamSources ?? {})) {
      const record = parseStreamSourceRecord(value)
      this.streams.set(record.id, record)
    }
    for (const value of Object.values(parsed.rules ?? {})) {
      const record = parseRuleRecord(value)
      this.rules.set(record.id, record)
    }
    for (const value of Object.values(parsed.stagedContexts ?? {})) {
      const record = parseStagedContextRecord(value)
      this.staged.set(record.id, record)
    }
    for (const value of Object.values(parsed.delegations ?? {})) {
      const record = parseDelegationRecord(value)
      this.delegations.set(record.id, record)
    }
  }

  private persist<R>(
    prepare: (draft: {
      scripts: Map<string, ScriptRecord>
      streams: Map<string, StreamSourceRecord>
      rules: Map<string, RuleRecord>
      staged: Map<string, StagedContextRecord>
      delegations: Map<string, DelegationRecord>
    }) => { readonly changed: boolean; readonly result: R },
  ): Promise<R> {
    const job = this.writeChain.then(async (): Promise<R> => {
      const draft = {
        scripts: new Map(this.scripts),
        streams: new Map(this.streams),
        rules: new Map(this.rules),
        staged: new Map(this.staged),
        delegations: new Map(this.delegations),
      }
      const { changed, result } = prepare(draft)
      if (!changed) {
        return result
      }
      const snapshot: PersistedSnapshot = {
        version: 1,
        scripts: Object.fromEntries(draft.scripts.entries()),
        streamSources: Object.fromEntries(draft.streams.entries()),
        rules: Object.fromEntries(draft.rules.entries()),
        stagedContexts: Object.fromEntries(draft.staged.entries()),
        delegations: Object.fromEntries(draft.delegations.entries()),
      }
      await mkdir(dirname(this.filePath), { recursive: true })
      this.tmpSeq += 1
      const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.${this.tmpSeq}.tmp`
      try {
        await writeFile(tmpPath, JSON.stringify(snapshot, null, 2), 'utf8')
        await rename(tmpPath, this.filePath)
      } catch (error: unknown) {
        await unlink(tmpPath).catch(() => {})
        throw error
      }
      // Commit to live in-memory maps strictly after atomic rename succeeds.
      this.replaceMap(this.scripts, draft.scripts)
      this.replaceMap(this.streams, draft.streams)
      this.replaceMap(this.rules, draft.rules)
      this.replaceMap(this.staged, draft.staged)
      this.replaceMap(this.delegations, draft.delegations)
      return result
    })
    this.writeChain = job.then(
      () => {},
      () => {},
    )
    return job
  }

  private replaceMap<K, V>(target: Map<K, V>, next: Map<K, V>): void {
    target.clear()
    for (const [k, v] of next.entries()) {
      target.set(k, v)
    }
  }

  listScripts(): ScriptRecord[] {
    return [...this.scripts.values()]
  }

  getScript(id: string): ScriptRecord | undefined {
    return this.scripts.get(id)
  }

  putScript(record: ScriptRecord): Promise<void> {
    return this.persist((draft) => {
      draft.scripts.set(record.id, record)
      return { changed: true, result: undefined }
    })
  }

  deleteScript(id: string): Promise<boolean> {
    return this.persist((draft) => {
      const deleted = draft.scripts.delete(id)
      return { changed: deleted, result: deleted }
    })
  }

  listStreamSources(): StreamSourceRecord[] {
    return [...this.streams.values()]
  }

  getStreamSource(id: string): StreamSourceRecord | undefined {
    return this.streams.get(id)
  }

  putStreamSource(record: StreamSourceRecord): Promise<void> {
    return this.persist((draft) => {
      draft.streams.set(record.id, record)
      return { changed: true, result: undefined }
    })
  }

  deleteStreamSource(id: string): Promise<boolean> {
    return this.persist((draft) => {
      const deleted = draft.streams.delete(id)
      return { changed: deleted, result: deleted }
    })
  }

  listRules(): RuleRecord[] {
    return [...this.rules.values()]
  }

  getRule(id: string): RuleRecord | undefined {
    return this.rules.get(id)
  }

  putRule(record: RuleRecord): Promise<void> {
    return this.persist((draft) => {
      draft.rules.set(record.id, record)
      return { changed: true, result: undefined }
    })
  }

  deleteRule(id: string): Promise<boolean> {
    return this.persist((draft) => {
      const deleted = draft.rules.delete(id)
      return { changed: deleted, result: deleted }
    })
  }

  listStagedContexts(scopeKey?: string): StagedContextRecord[] {
    const items = [...this.staged.values()]
    const filtered =
      scopeKey === undefined ? items : items.filter((item) => item.scopeKey === scopeKey)
    return filtered.sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  }

  putStagedContext(record: StagedContextRecord): Promise<void> {
    return this.persist((draft) => {
      draft.staged.set(record.id, record)
      return { changed: true, result: undefined }
    })
  }

  deleteStagedContexts(ids: readonly string[]): Promise<void> {
    if (ids.length === 0) return Promise.resolve()
    return this.persist((draft) => {
      let changed = false
      for (const id of ids) {
        if (draft.staged.delete(id)) changed = true
      }
      return { changed, result: undefined }
    })
  }

  listDelegations(): DelegationRecord[] {
    return [...this.delegations.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  }

  getDelegation(id: string): DelegationRecord | undefined {
    return this.delegations.get(id)
  }

  putDelegation(record: DelegationRecord): Promise<void> {
    return this.persist((draft) => {
      draft.delegations.set(record.id, record)
      return { changed: true, result: undefined }
    })
  }

  deleteDelegation(id: string): Promise<boolean> {
    return this.persist((draft) => {
      const deleted = draft.delegations.delete(id)
      return { changed: deleted, result: deleted }
    })
  }
}
