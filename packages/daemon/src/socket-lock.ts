import { mkdir, open, readFile, stat, unlink } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { dirname } from 'node:path'

const SOCKET_LOCK_STALE_MS = 10_000
const SOCKET_LOCK_TIMEOUT_MS = 5_000
const SOCKET_LOCK_POLL_MS = 50

function getErrnoCode(error: unknown): string | undefined {
  return error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error: unknown) {
    return getErrnoCode(error) === 'EPERM'
  }
}

export function isUnixSocketLive(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection(socketPath)
    let settled = false
    const done = (live: boolean) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(live)
    }
    const timer = setTimeout(() => done(false), 500)
    timer.unref?.()
    socket.once('connect', () => {
      clearTimeout(timer)
      done(true)
    })
    socket.once('error', () => {
      clearTimeout(timer)
      done(false)
    })
  })
}

export async function acquireSocketLock(lockPath: string): Promise<() => Promise<void>> {
  await mkdir(dirname(lockPath), { recursive: true, mode: 0o700 })
  const deadline = Date.now() + SOCKET_LOCK_TIMEOUT_MS

  for (;;) {
    try {
      const handle = await open(lockPath, 'wx', 0o600)
      try {
        await handle.writeFile(JSON.stringify({ pid: process.pid, createdAt: Date.now() }), 'utf8')
      } finally {
        await handle.close()
      }
      return async () => {
        try {
          const raw = await readFile(lockPath, 'utf8')
          const parsed = JSON.parse(raw) as { pid?: unknown }
          if (parsed.pid === process.pid) {
            await unlink(lockPath).catch(() => {})
          }
        } catch {
          // Lock already cleaned up.
        }
      }
    } catch (error: unknown) {
      if (getErrnoCode(error) !== 'EEXIST') {
        throw error
      }
      let stale = false
      try {
        const raw = await readFile(lockPath, 'utf8')
        const parsed = JSON.parse(raw) as { pid?: unknown; createdAt?: unknown }
        const pid = typeof parsed.pid === 'number' ? parsed.pid : -1
        const createdAt = typeof parsed.createdAt === 'number' ? parsed.createdAt : 0
        if (!isPidAlive(pid) || Date.now() - createdAt > SOCKET_LOCK_STALE_MS) {
          stale = true
        }
      } catch {
        try {
          const st = await stat(lockPath)
          if (Date.now() - st.mtimeMs > SOCKET_LOCK_STALE_MS) {
            stale = true
          }
        } catch {
          continue
        }
      }
      if (stale) {
        await unlink(lockPath).catch(() => {})
        continue
      }
      if (Date.now() >= deadline) {
        const err = new Error(
          `Timed out acquiring daemon socket lock "${lockPath}"`,
        ) as NodeJS.ErrnoException
        err.code = 'EADDRINUSE'
        throw err
      }
      await new Promise((r) => setTimeout(r, SOCKET_LOCK_POLL_MS))
    }
  }
}
