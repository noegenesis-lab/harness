import { createHash, randomUUID } from 'node:crypto'
import { type FSWatcher, watch } from 'node:fs'
import { lstat, mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { DispatchMetadata } from '@noegenesis/harness-core'

export interface QueuedWakeup {
  readonly id: string
  readonly sessionId: string
  readonly mode: 'followup' | 'steer'
  readonly text: string
  readonly meta: DispatchMetadata
  readonly createdAt: string
}

export interface WaitForWakeupsOptions {
  readonly timeoutMs?: number
  readonly pollIntervalMs?: number
  readonly signal?: AbortSignal
}

export interface WakeupQueue {
  enqueue(input: Omit<QueuedWakeup, 'id' | 'createdAt'>): Promise<QueuedWakeup>
  claimAll(sessionId: string): Promise<QueuedWakeup[]>
  hasActiveWaiter(sessionId: string): Promise<boolean>
  waitForWakeups(sessionId: string, options?: WaitForWakeupsOptions): Promise<QueuedWakeup[]>
}

const DEFAULT_POLL_INTERVAL_MS = 500
const WAITER_PREFIX = '.waiter.'

function safeSessionSegment(sessionId: string): string {
  const cleaned = sessionId.replace(/[^a-zA-Z0-9._-]/g, '_')
  if (cleaned.length === 0 || cleaned === '.' || cleaned === '..' || cleaned.length > 128) {
    return `s-${createHash('sha256').update(sessionId).digest('hex').slice(0, 32)}`
  }
  return cleaned
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error: unknown) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

async function ensureSecureDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  if (typeof process.getuid === 'function') {
    const info = await lstat(dir)
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error(`Refusing to use non-directory wakeup queue path: ${dir}`)
    }
    if (info.uid !== process.getuid()) {
      throw new Error(`Refusing to use wakeup queue directory owned by another user: ${dir}`)
    }
  }
}

/**
 * Atomic, file-backed per-session wakeup queue (`<queueDir>/<sessionId>/<ts>-<uuid>.json`).
 *
 * Uses one immutable file per wakeup with `rename`-based atomic claiming so concurrent
 * producers (the MCP embedded daemon) and consumers (`noema-agy-wait` background tasks
 * or `PreInvocation` / `Stop` hooks) never lose or duplicate wakeups.
 */
export class FileWakeupQueue implements WakeupQueue {
  constructor(private readonly baseDir: string) {}

  get queueDir(): string {
    return this.baseDir
  }

  private sessionDir(sessionId: string): string {
    return join(this.baseDir, safeSessionSegment(sessionId))
  }

  private async ensureSessionDir(sessionId: string): Promise<string> {
    await ensureSecureDir(dirname(this.baseDir))
    await ensureSecureDir(this.baseDir)
    const dir = this.sessionDir(sessionId)
    await ensureSecureDir(dir)
    return dir
  }

  async enqueue(input: Omit<QueuedWakeup, 'id' | 'createdAt'>): Promise<QueuedWakeup> {
    const dir = await this.ensureSessionDir(input.sessionId)
    const id = randomUUID()
    const createdAt = new Date().toISOString()
    const item: QueuedWakeup = {
      id,
      sessionId: input.sessionId,
      mode: input.mode,
      text: input.text,
      meta: input.meta,
      createdAt,
    }
    const stamp = String(Date.now()).padStart(16, '0')
    const tmpPath = join(dir, `.tmp-${stamp}-${id}.json`)
    const finalPath = join(dir, `${stamp}-${id}.json`)
    await writeFile(tmpPath, `${JSON.stringify(item)}\n`, { encoding: 'utf8', mode: 0o600 })
    await rename(tmpPath, finalPath)
    return item
  }

  async claimAll(sessionId: string): Promise<QueuedWakeup[]> {
    const dir = this.sessionDir(sessionId)
    let entries: string[]
    try {
      entries = await readdir(dir)
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return []
      }
      throw error
    }

    const wakeupFiles = entries.filter((name) => !name.startsWith('.') && name.endsWith('.json'))
    wakeupFiles.sort()

    const claimed: QueuedWakeup[] = []
    for (const file of wakeupFiles) {
      const srcPath = join(dir, file)
      const claimedPath = join(dir, `.claimed-${process.pid}-${randomUUID().slice(0, 8)}-${file}`)
      try {
        await rename(srcPath, claimedPath)
      } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          // Another consumer claimed this file first.
          continue
        }
        throw error
      }
      try {
        const raw = await readFile(claimedPath, 'utf8')
        const parsed = JSON.parse(raw) as QueuedWakeup
        if (typeof parsed.text === 'string' && typeof parsed.id === 'string') {
          claimed.push(parsed)
        }
      } catch {
        // Ignore corrupted wakeup file so it does not wedge the queue.
      } finally {
        await unlink(claimedPath).catch(() => {})
      }
    }
    return claimed
  }

  async hasActiveWaiter(sessionId: string): Promise<boolean> {
    const dir = this.sessionDir(sessionId)
    let entries: string[]
    try {
      entries = await readdir(dir)
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return false
      }
      throw error
    }

    let alive = false
    for (const name of entries) {
      if (!name.startsWith(WAITER_PREFIX)) continue
      const pidText = name.slice(WAITER_PREFIX.length)
      const pid = Number.parseInt(pidText, 10)
      if (isPidAlive(pid)) {
        alive = true
      } else {
        await unlink(join(dir, name)).catch(() => {})
      }
    }
    return alive
  }

  async waitForWakeups(
    sessionId: string,
    options: WaitForWakeupsOptions = {},
  ): Promise<QueuedWakeup[]> {
    const dir = await this.ensureSessionDir(sessionId)

    // Fast path: return immediately if wakeups are already queued.
    const existing = await this.claimAll(sessionId)
    if (existing.length > 0) {
      return existing
    }

    if (options.signal?.aborted) {
      return []
    }

    const waiterFile = join(dir, `${WAITER_PREFIX}${process.pid}`)
    await writeFile(waiterFile, `${Date.now()}\n`, { encoding: 'utf8', mode: 0o600 })

    return new Promise<QueuedWakeup[]>((resolve, reject) => {
      let settled = false
      let checking = false
      let pendingRecheck = false
      let watcher: FSWatcher | undefined
      let pollTimer: ReturnType<typeof setInterval> | undefined
      let timeoutTimer: ReturnType<typeof setTimeout> | undefined

      const cleanup = async () => {
        if (watcher !== undefined) {
          watcher.close()
          watcher = undefined
        }
        if (pollTimer !== undefined) {
          clearInterval(pollTimer)
          pollTimer = undefined
        }
        if (timeoutTimer !== undefined) {
          clearTimeout(timeoutTimer)
          timeoutTimer = undefined
        }
        options.signal?.removeEventListener('abort', onAbort)
        await unlink(waiterFile).catch(() => {})
      }

      const finish = (items: QueuedWakeup[], err?: unknown) => {
        if (settled) return
        settled = true
        void cleanup().finally(() => {
          if (err !== undefined) {
            reject(err)
          } else {
            resolve(items)
          }
        })
      }

      const onAbort = () => {
        finish([])
      }

      const checkNow = () => {
        if (settled) return
        if (checking) {
          pendingRecheck = true
          return
        }
        checking = true
        void this.claimAll(sessionId)
          .then((items) => {
            checking = false
            if (settled) return
            if (items.length > 0) {
              finish(items)
              return
            }
            if (pendingRecheck) {
              pendingRecheck = false
              checkNow()
            }
          })
          .catch((error: unknown) => {
            checking = false
            finish([], error)
          })
      }

      options.signal?.addEventListener('abort', onAbort, { once: true })

      try {
        watcher = watch(dir, () => {
          checkNow()
        })
        watcher.on('error', () => {
          // Fall back to periodic polling if the OS watcher encounters an error.
        })
      } catch {
        // Fall back to periodic polling if fs.watch is unavailable.
      }

      const pollMs = Math.max(50, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS)
      pollTimer = setInterval(checkNow, pollMs)

      if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
        timeoutTimer = setTimeout(() => {
          finish([])
        }, options.timeoutMs)
      }

      // Close the race window between initial claimAll() and watch() setup.
      checkNow()
    })
  }
}
