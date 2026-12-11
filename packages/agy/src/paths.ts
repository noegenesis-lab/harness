import { createHash } from 'node:crypto'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

export interface AgyPaths {
  readonly dataDir: string
  readonly stateFilePath: string
  readonly scriptsDir: string
  readonly socketPath: string
  readonly wakeupQueueDir: string
}

export function defaultHomeSocketPath(): string {
  const defaultDir = join(homedir(), '.gemini', 'noema-wakeup')
  return process.platform === 'win32'
    ? `\\\\.\\pipe\\noema-wakeup-${createHash('sha256').update(defaultDir).digest('hex').slice(0, 16)}`
    : join(defaultDir, 'wakeup.sock')
}

/**
 * Default per-user wakeup queue directory under the OS temp directory.
 * Placed under `tmpdir()` (mode `0o700`) so `noema-agy-wait` background tasks can watch
 * and atomically consume wakeup events inside Antigravity's standard terminal sandbox
 * without requiring `BypassSandbox`.
 */
export function defaultWakeupQueueDir(): string {
  const userKey =
    typeof process.getuid === 'function'
      ? String(process.getuid())
      : createHash('sha256')
          .update(process.env.USERNAME ?? homedir())
          .digest('hex')
          .slice(0, 12)
  return join(tmpdir(), `noema-harness-${userKey}`, 'wakeups')
}

/**
 * Resolve persistent paths for the Antigravity plugin (Sidecar, MCP Server, Hooks, and Waiter).
 * Respects `NOEMA_WAKEUP_DATA_DIR`, Antigravity's `PLUGIN_DATA`, and falls back to `~/.gemini/noema-wakeup`.
 */
export function resolveAgyPaths(overrides?: Partial<AgyPaths>): AgyPaths {
  const dataDir =
    overrides?.dataDir ??
    process.env.NOEMA_WAKEUP_DATA_DIR ??
    process.env.PLUGIN_DATA ??
    join(homedir(), '.gemini', 'noema-wakeup')

  const stateFilePath =
    overrides?.stateFilePath ?? process.env.NOEMA_WAKEUP_STATE_FILE ?? join(dataDir, 'state.json')

  const scriptsDir =
    overrides?.scriptsDir ?? process.env.NOEMA_WAKEUP_SCRIPTS_DIR ?? join(dataDir, 'scripts')

  const defaultSocket =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\noema-wakeup-${createHash('sha256').update(dataDir).digest('hex').slice(0, 16)}`
      : join(dataDir, 'wakeup.sock')

  const socketPath = overrides?.socketPath ?? process.env.NOEMA_WAKEUP_SOCKET ?? defaultSocket

  const wakeupQueueDir =
    overrides?.wakeupQueueDir ?? process.env.NOEMA_WAKEUP_QUEUE_DIR ?? defaultWakeupQueueDir()

  return { dataDir, stateFilePath, scriptsDir, socketPath, wakeupQueueDir }
}
