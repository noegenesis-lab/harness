import { randomUUID } from 'node:crypto'
import { isAbsolute, join, resolve } from 'node:path'
import type {
  DynamicContextInvocation,
  ScriptKind,
  ScriptRecord,
  ScriptRef,
  ScriptSource,
} from '../domain/types.js'
import type { Clock, FileSystemPort, WakeupStateRepository } from './ports.js'

const VALID_SCRIPT_KINDS = new Set<ScriptKind>(['trigger', 'context', 'combined'])

export interface SaveScriptRequest {
  readonly id?: string
  readonly name: string
  readonly kind: ScriptKind
  readonly description?: string
  readonly tags?: readonly string[]
  readonly paramsHint?: string
  /** Write file content to `path` (or plugin default directory when `path` is omitted). */
  readonly content?: string
  /** Optional filename extension when saving into the default directory (default: `.mjs`). */
  readonly extension?: string
  /** Explicit file path chosen by the Agent (absolute or relative). */
  readonly path?: string
  readonly runtime?: string
  readonly cwd?: string
  /** Direct command source instead of a single script file. */
  readonly command?: readonly string[]
}

export function sanitizeIdFragment(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return cleaned.length > 0 ? cleaned : `item-${randomUUID().slice(0, 8)}`
}

/**
 * Cohesive internal manager for reusable script assets, path resolution, and ref lookups.
 */
export class ScriptRegistry {
  constructor(
    private readonly repository: WakeupStateRepository,
    private readonly fs: FileSystemPort,
    private readonly clock: Clock,
  ) {}

  async saveScript(request: SaveScriptRequest): Promise<ScriptRecord> {
    if (!VALID_SCRIPT_KINDS.has(request.kind)) {
      throw new Error(`Script kind must be 'trigger', 'context', or 'combined'`)
    }
    const nowIso = new Date(this.clock.now()).toISOString()
    const id = request.id ?? sanitizeIdFragment(request.name)
    const existing = this.repository.getScript(id)

    let source: ScriptSource
    if (request.command !== undefined && request.command.length > 0) {
      if (request.command[0]?.trim().length === 0) {
        throw new Error('Script command[0] must be a non-empty string')
      }
      source = {
        kind: 'command',
        command: [...request.command],
        ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
      }
    } else {
      let targetPath: string
      if (request.path !== undefined && request.path.trim().length > 0) {
        targetPath = isAbsolute(request.path) ? request.path : resolve(request.path)
      } else if (existing?.source.kind === 'path') {
        targetPath = existing.source.path
      } else {
        const ext = request.extension?.startsWith('.')
          ? request.extension
          : `.${request.extension ?? 'mjs'}`
        targetPath = join(this.fs.defaultScriptsDir(), `${id}${ext}`)
      }

      if (request.content !== undefined) {
        await this.fs.writeFile(targetPath, request.content)
      }

      source = {
        kind: 'path',
        path: targetPath,
        ...(request.runtime === undefined ? {} : { runtime: request.runtime }),
        ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
      }
    }

    const record: ScriptRecord = {
      id,
      name: request.name,
      kind: request.kind,
      source,
      createdAt: existing?.createdAt ?? nowIso,
      updatedAt: nowIso,
      ...(request.description === undefined ? {} : { description: request.description }),
      ...(request.tags === undefined ? {} : { tags: [...request.tags] }),
      ...(request.paramsHint === undefined ? {} : { paramsHint: request.paramsHint }),
    }
    await this.repository.putScript(record)
    return record
  }

  listScripts(): ScriptRecord[] {
    return this.repository.listScripts().sort((a, b) => a.id.localeCompare(b.id))
  }

  getScript(id: string): ScriptRecord | undefined {
    return this.repository.getScript(id)
  }

  async readScriptContent(id: string): Promise<{ record: ScriptRecord; content?: string }> {
    const record = this.repository.getScript(id)
    if (record === undefined) {
      throw new Error(`Script "${id}" not found`)
    }
    if (record.source.kind === 'path') {
      const exists = await this.fs.exists(record.source.path)
      if (!exists) {
        throw new Error(`Script file does not exist at "${record.source.path}"`)
      }
      const content = await this.fs.readFile(record.source.path)
      return { record, content }
    }
    return { record }
  }

  deleteScript(id: string): Promise<boolean> {
    return this.repository.deleteScript(id)
  }

  resolveScriptRef(ref: ScriptRef): ScriptSource {
    if (ref.kind === 'id') {
      const script = this.repository.getScript(ref.id)
      if (script === undefined) {
        throw new Error(`Referenced script "${ref.id}" not found in registry`)
      }
      return script.source
    }
    if (ref.kind === 'builtin') {
      throw new Error(`Built-in trigger "${ref.builtin}" cannot be used as a script source`)
    }
    return ref
  }

  normalizeDynamicContextRef(inv: DynamicContextInvocation): ScriptRef {
    if (typeof inv.script !== 'string') return inv.script
    if (this.repository.getScript(inv.script) !== undefined) {
      return { kind: 'id', id: inv.script }
    }
    return { kind: 'path', path: inv.script }
  }
}
