import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'

export interface AgyPaths {
  readonly dataDir: string
  readonly stateFilePath: string
  readonly scriptsDir: string
  readonly socketPath: string
}

export function defaultHomeSocketPath(): string {
  const defaultDir = join(homedir(), '.gemini', 'noema-wakeup')
  return process.platform === 'win32'
    ? `\\\\.\\pipe\\noema-wakeup-${createHash('sha256').update(defaultDir).digest('hex').slice(0, 16)}`
    : join(defaultDir, 'wakeup.sock')
}

/**
 * Resolve persistent paths for the Antigravity plugin (Sidecar, MCP Server, and Hooks).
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

  return { dataDir, stateFilePath, scriptsDir, socketPath }
}
