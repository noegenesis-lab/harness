import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'

export interface DaemonPaths {
  readonly dataDir: string
  readonly dbPath: string
  readonly socketPath: string
  readonly lockPath: string
  readonly scriptsDir: string
  readonly delegationsDir: string
}

export const DEFAULT_HTTP_HOST = '127.0.0.1'
export const DEFAULT_HTTP_PORT = 43120

/**
 * Resolve persistent paths for the central `noema daemon` instance.
 * Respects `NOEMA_DAEMON_DATA_DIR`, `NOEMA_DAEMON_DB`, and `NOEMA_DAEMON_SOCKET`.
 */
export function resolveDaemonPaths(overrides?: Partial<DaemonPaths>): DaemonPaths {
  const dataDir =
    overrides?.dataDir ??
    process.env.NOEMA_DAEMON_DATA_DIR?.trim() ??
    join(homedir(), '.noema-daemon')

  const dbPath =
    overrides?.dbPath ?? process.env.NOEMA_DAEMON_DB?.trim() ?? join(dataDir, 'daemon.sqlite')

  const defaultSocket =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\noema-daemon-${createHash('sha256').update(dataDir).digest('hex').slice(0, 16)}`
      : join(dataDir, 'daemon.sock')

  const socketPath =
    overrides?.socketPath ?? process.env.NOEMA_DAEMON_SOCKET?.trim() ?? defaultSocket

  const lockPath = overrides?.lockPath ?? `${socketPath}.lock`
  const scriptsDir = overrides?.scriptsDir ?? join(dataDir, 'scripts')
  const delegationsDir = overrides?.delegationsDir ?? join(dataDir, 'delegations')

  return { dataDir, dbPath, socketPath, lockPath, scriptsDir, delegationsDir }
}
