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
interface CollectionRecordMap {
  scripts: ScriptRecord
  streams: StreamSourceRecord
  rules: RuleRecord
  staged: StagedContextRecord
  delegations: DelegationRecord
}

type CollectionKey = keyof CollectionRecordMap
type CollectionMaps = { [K in CollectionKey]: Map<string, CollectionRecordMap[K]> }

function serializeMap<V>(map: ReadonlyMap<string, V>): string {
  return JSON.stringify(Object.fromEntries(map.entries()))
}

export class JsonFileWakeupRepository implements WakeupRepository {
  private readonly collections: CollectionMaps = {
    scripts: new Map<string, ScriptRecord>(),
    streams: new Map<string, StreamSourceRecord>(),
    rules: new Map<string, RuleRecord>(),
    staged: new Map<string, StagedContextRecord>(),
    delegations: new Map<string, DelegationRecord>(),
  }
  private readonly serialized: Record<CollectionKey, string> = {
    scripts: '{}',
    streams: '{}',
    rules: '{}',
    staged: '{}',
    delegations: '{}',
  }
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
      this.collections.scripts.set(record.id, record)
    }
    for (const value of Object.values(parsed.streamSources ?? {})) {
      const record = parseStreamSourceRecord(value)
      this.collections.streams.set(record.id, record)
    }
    for (const value of Object.values(parsed.rules ?? {})) {
      const record = parseRuleRecord(value)
      this.collections.rules.set(record.id, record)
    }
    for (const value of Object.values(parsed.stagedContexts ?? {})) {
      const record = parseStagedContextRecord(value)
      this.collections.staged.set(record.id, record)
    }
    for (const value of Object.values(parsed.delegations ?? {})) {
      const record = parseDelegationRecord(value)
      this.collections.delegations.set(record.id, record)
    }
    this.serialized.scripts = serializeMap(this.collections.scripts)
    this.serialized.streams = serializeMap(this.collections.streams)
    this.serialized.rules = serializeMap(this.collections.rules)
    this.serialized.staged = serializeMap(this.collections.staged)
    this.serialized.delegations = serializeMap(this.collections.delegations)
  }

  private persistCollection<K extends CollectionKey, R>(
    key: K,
    prepare: (draft: Map<string, CollectionRecordMap[K]>) => {
      readonly changed: boolean
      readonly result: R
    },
  ): Promise<R> {
    const job = this.writeChain.then(async (): Promise<R> => {
      const live: Map<string, CollectionRecordMap[K]> = this.collections[key]
      const draft = new Map<string, CollectionRecordMap[K]>(live)
      const { changed, result } = prepare(draft)
      if (!changed) {
        return result
      }
      const nextCollectionJson = serializeMap(draft)
      const scriptsJson = key === 'scripts' ? nextCollectionJson : this.serialized.scripts
      const streamsJson = key === 'streams' ? nextCollectionJson : this.serialized.streams
      const rulesJson = key === 'rules' ? nextCollectionJson : this.serialized.rules
      const stagedJson = key === 'staged' ? nextCollectionJson : this.serialized.staged
      const delegationsJson =
        key === 'delegations' ? nextCollectionJson : this.serialized.delegations
      const payload = `{"version":1,"scripts":${scriptsJson},"streamSources":${streamsJson},"rules":${rulesJson},"stagedContexts":${stagedJson},"delegations":${delegationsJson}}`

      await mkdir(dirname(this.filePath), { recursive: true })
      this.tmpSeq += 1
      const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.${this.tmpSeq}.tmp`
      try {
        await writeFile(tmpPath, payload, 'utf8')
        await rename(tmpPath, this.filePath)
      } catch (error: unknown) {
        await unlink(tmpPath).catch(() => {})
        throw error
      }
      // Commit to live in-memory map & serialized cache strictly after atomic rename succeeds.
      this.collections[key] = draft as CollectionMaps[K]
      this.serialized[key] = nextCollectionJson
      return result
    })
    this.writeChain = job.then(
      () => {},
      () => {},
    )
    return job
  }

  listScripts(): ScriptRecord[] {
    return [...this.collections.scripts.values()]
  }

  getScript(id: string): ScriptRecord | undefined {
    return this.collections.scripts.get(id)
  }

  putScript(record: ScriptRecord): Promise<void> {
    return this.persistCollection('scripts', (draft) => {
      draft.set(record.id, record)
      return { changed: true, result: undefined }
    })
  }

  deleteScript(id: string): Promise<boolean> {
    return this.persistCollection('scripts', (draft) => {
      const deleted = draft.delete(id)
      return { changed: deleted, result: deleted }
    })
  }

  listStreamSources(): StreamSourceRecord[] {
    return [...this.collections.streams.values()]
  }

  getStreamSource(id: string): StreamSourceRecord | undefined {
    return this.collections.streams.get(id)
  }

  putStreamSource(record: StreamSourceRecord): Promise<void> {
    return this.persistCollection('streams', (draft) => {
      draft.set(record.id, record)
      return { changed: true, result: undefined }
    })
  }

  deleteStreamSource(id: string): Promise<boolean> {
    return this.persistCollection('streams', (draft) => {
      const deleted = draft.delete(id)
      return { changed: deleted, result: deleted }
    })
  }

  listRules(): RuleRecord[] {
    return [...this.collections.rules.values()]
  }

  getRule(id: string): RuleRecord | undefined {
    return this.collections.rules.get(id)
  }

  putRule(record: RuleRecord): Promise<void> {
    return this.persistCollection('rules', (draft) => {
      draft.set(record.id, record)
      return { changed: true, result: undefined }
    })
  }

  deleteRule(id: string): Promise<boolean> {
    return this.persistCollection('rules', (draft) => {
      const deleted = draft.delete(id)
      return { changed: deleted, result: deleted }
    })
  }

  listStagedContexts(scopeKey?: string): StagedContextRecord[] {
    const items = [...this.collections.staged.values()]
    const filtered =
      scopeKey === undefined ? items : items.filter((item) => item.scopeKey === scopeKey)
    return filtered.sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  }

  putStagedContext(record: StagedContextRecord): Promise<void> {
    return this.persistCollection('staged', (draft) => {
      draft.set(record.id, record)
      return { changed: true, result: undefined }
    })
  }

  deleteStagedContexts(ids: readonly string[]): Promise<void> {
    if (ids.length === 0) return Promise.resolve()
    return this.persistCollection('staged', (draft) => {
      let changed = false
      for (const id of ids) {
        if (draft.delete(id)) changed = true
      }
      return { changed, result: undefined }
    })
  }

  listDelegations(): DelegationRecord[] {
    return [...this.collections.delegations.values()].sort((a, b) =>
      a.createdAt.localeCompare(b.createdAt),
    )
  }

  getDelegation(id: string): DelegationRecord | undefined {
    return this.collections.delegations.get(id)
  }

  putDelegation(record: DelegationRecord): Promise<void> {
    return this.persistCollection('delegations', (draft) => {
      draft.set(record.id, record)
      return { changed: true, result: undefined }
    })
  }

  deleteDelegation(id: string): Promise<boolean> {
    return this.persistCollection('delegations', (draft) => {
      const deleted = draft.delete(id)
      return { changed: deleted, result: deleted }
    })
  }
}
