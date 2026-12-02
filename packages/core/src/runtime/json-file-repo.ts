import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import {
  parseRuleRecord,
  parseScriptRecord,
  parseStagedContextRecord,
  parseStreamSourceRecord,
} from '../domain/schema.js'
import type {
  RuleRecord,
  ScriptRecord,
  StagedContextRecord,
  StreamSourceRecord,
} from '../domain/types.js'
import type { WakeupRepository } from '../services/ports.js'

interface PersistedSnapshot {
  readonly version: 1
  readonly scripts: Record<string, ScriptRecord>
  readonly streamSources: Record<string, StreamSourceRecord>
  readonly rules: Record<string, RuleRecord>
  readonly stagedContexts: Record<string, StagedContextRecord>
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
  private writeChain: Promise<void> = Promise.resolve()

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
  }

  private persist(mutate: () => void): Promise<void> {
    const job = this.writeChain.then(async () => {
      mutate()
      const snapshot: PersistedSnapshot = {
        version: 1,
        scripts: Object.fromEntries(this.scripts.entries()),
        streamSources: Object.fromEntries(this.streams.entries()),
        rules: Object.fromEntries(this.rules.entries()),
        stagedContexts: Object.fromEntries(this.staged.entries()),
      }
      await mkdir(dirname(this.filePath), { recursive: true })
      const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`
      await writeFile(tmpPath, JSON.stringify(snapshot, null, 2), 'utf8')
      await rename(tmpPath, this.filePath)
    })
    this.writeChain = job.catch(() => {})
    return job
  }

  listScripts(): ScriptRecord[] {
    return [...this.scripts.values()]
  }

  getScript(id: string): ScriptRecord | undefined {
    return this.scripts.get(id)
  }

  putScript(record: ScriptRecord): Promise<void> {
    return this.persist(() => {
      this.scripts.set(record.id, record)
    })
  }

  async deleteScript(id: string): Promise<boolean> {
    if (!this.scripts.has(id)) return false
    await this.persist(() => {
      this.scripts.delete(id)
    })
    return true
  }

  listStreamSources(): StreamSourceRecord[] {
    return [...this.streams.values()]
  }

  getStreamSource(id: string): StreamSourceRecord | undefined {
    return this.streams.get(id)
  }

  putStreamSource(record: StreamSourceRecord): Promise<void> {
    return this.persist(() => {
      this.streams.set(record.id, record)
    })
  }

  async deleteStreamSource(id: string): Promise<boolean> {
    if (!this.streams.has(id)) return false
    await this.persist(() => {
      this.streams.delete(id)
    })
    return true
  }

  listRules(): RuleRecord[] {
    return [...this.rules.values()]
  }

  getRule(id: string): RuleRecord | undefined {
    return this.rules.get(id)
  }

  putRule(record: RuleRecord): Promise<void> {
    return this.persist(() => {
      this.rules.set(record.id, record)
    })
  }

  async deleteRule(id: string): Promise<boolean> {
    if (!this.rules.has(id)) return false
    await this.persist(() => {
      this.rules.delete(id)
    })
    return true
  }

  listStagedContexts(scopeKey?: string): StagedContextRecord[] {
    const items = [...this.staged.values()]
    const filtered =
      scopeKey === undefined ? items : items.filter((item) => item.scopeKey === scopeKey)
    return filtered.sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  }

  putStagedContext(record: StagedContextRecord): Promise<void> {
    return this.persist(() => {
      this.staged.set(record.id, record)
    })
  }

  async deleteStagedContexts(ids: readonly string[]): Promise<void> {
    if (ids.length === 0) return
    await this.persist(() => {
      for (const id of ids) {
        this.staged.delete(id)
      }
    })
  }
}
