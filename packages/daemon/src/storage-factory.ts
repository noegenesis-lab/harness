import type { DaemonPaths } from './paths.js'
import { SqliteWakeupRepository } from './sqlite-repo.js'
import type { DaemonStorageBackend, DaemonStorageConfig, DaemonStore } from './storage-port.js'
import { type LibSqlClientLike, TursoWakeupRepository } from './turso-repo.js'

export function resolveStorageConfig(
  paths: DaemonPaths,
  env: NodeJS.ProcessEnv = process.env,
  explicit?: Partial<{
    readonly backend: DaemonStorageBackend
    readonly dbPath: string
    readonly tursoUrl: string
    readonly tursoAuthToken: string
  }>,
): DaemonStorageConfig {
  const rawBackend = explicit?.backend ?? env.NOEMA_DAEMON_STORAGE?.trim().toLowerCase()
  const backend: DaemonStorageBackend = rawBackend === 'turso' ? 'turso' : 'sqlite'
  if (
    rawBackend !== undefined &&
    rawBackend.length > 0 &&
    rawBackend !== 'sqlite' &&
    rawBackend !== 'turso'
  ) {
    throw new Error(
      `Unsupported NOEMA_DAEMON_STORAGE "${rawBackend}" (expected "sqlite" or "turso")`,
    )
  }
  if (backend === 'turso') {
    const url = explicit?.tursoUrl ?? env.NOEMA_TURSO_URL?.trim() ?? `file:${paths.dbPath}`
    const authToken = explicit?.tursoAuthToken ?? env.NOEMA_TURSO_AUTH_TOKEN?.trim()
    return {
      kind: 'turso',
      url,
      ...(authToken === undefined || authToken.length === 0 ? {} : { authToken }),
    }
  }
  return {
    kind: 'sqlite',
    dbPath: explicit?.dbPath ?? paths.dbPath,
  }
}

export async function openDaemonStore(
  config: DaemonStorageConfig,
  tursoClient?: LibSqlClientLike,
): Promise<DaemonStore> {
  if (config.kind === 'turso') {
    return TursoWakeupRepository.open({
      url: config.url,
      ...(config.authToken === undefined ? {} : { authToken: config.authToken }),
      ...(tursoClient === undefined ? {} : { client: tursoClient }),
    })
  }
  return new SqliteWakeupRepository(config.dbPath)
}
