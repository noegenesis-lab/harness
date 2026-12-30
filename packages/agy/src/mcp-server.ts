import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ChildProcessScriptRunner,
  ChildProcessStreamFactory,
  createDefaultDelegationDrivers,
  createHarnessToolSpecs,
  DelegationService,
  harnessToolMetadata,
  JsonFileWakeupRepository,
  LocalFileSystemPort,
  requestDaemon,
  WakeupService,
} from '@noegenesis/harness-core'
import { type AgentApiClient, AgySessionDispatcher } from './agy-dispatcher.js'
import { type AgySidecarHandle, startAgySidecar } from './daemon.js'
import { type IpcRequester, IpcTransportError, WakeupIpcClient } from './ipc.js'
import { type AgyPaths, defaultHomeSocketPath, resolveAgyPaths } from './paths.js'

function readPackageVersion(): string {
  try {
    const dir = dirname(fileURLToPath(import.meta.url))
    const raw = readFileSync(join(dir, '..', 'package.json'), 'utf8')
    const pkg = JSON.parse(raw) as { version?: unknown }
    if (typeof pkg.version === 'string' && pkg.version.length > 0) {
      return pkg.version
    }
  } catch {
    // Fall back when package.json is unavailable in synthetic environments.
  }
  return '0.0.0'
}

const PACKAGE_VERSION = readPackageVersion()

interface JsonRpcRequest {
  readonly jsonrpc?: string
  readonly id?: string | number | null
  readonly method: string
  readonly params?: Record<string, unknown>
}

interface JsonRpcResponse {
  readonly jsonrpc: '2.0'
  readonly id: string | number | null
  readonly result?: unknown
  readonly error?: { readonly code: number; readonly message: string }
}

const DEFAULT_PROTOCOL_VERSION = '2024-11-05'
const HEALTH_PROBE_TIMEOUT_MS = 500
// Headroom above DelegationService MAX_WAIT_TIMEOUT_MS (30_000ms) so bounded `wait`
// tool calls return their structured timeout payload instead of failing with IpcTimeoutError.
const TOOL_CALL_IPC_TIMEOUT_MS = 40_000

export interface AgyMcpServerOptions {
  readonly paths?: Partial<AgyPaths>
  readonly daemonSocketPath?: string
  readonly ipcClient?: IpcRequester
  readonly defaultSessionId?: string
  readonly serverVersion?: string
  /**
   * When true (default in `startStdioMcpServer`), automatically starts an embedded
   * `WakeupService` + `WakeupIpcServer` in-process if no external Antigravity Sidecar
   * is listening on `wakeup.sock`. Enables full timers, streams, Hooks, and `agentapi`
   * wakeups out of the box in `agy` CLI where Sidecars are not auto-launched.
   */
  readonly embeddedDaemon?: boolean
  readonly paused?: boolean
  readonly agentApi?: AgentApiClient
}

/**
 * Zero-dependency MCP JSON-RPC 2.0 request handler for Antigravity.
 * Proxies tool calls to the running Sidecar daemon over local IPC, optionally hosts an
 * embedded daemon when no external Sidecar is running (e.g. `agy` CLI), and falls back
 * to direct `JsonFileWakeupRepository` access if IPC cannot be established.
 */
export class AgyMcpHandler {
  private readonly paths: AgyPaths
  private readonly daemonSocketPath: string | undefined
  private readonly callerDelegationId: string | undefined
  private readonly explicitIpcClient: IpcRequester | undefined
  private ipc: IpcRequester
  private readonly defaultSessionId: string | undefined
  private readonly serverVersion: string
  private readonly hasExplicitSocket: boolean
  private readonly embeddedDaemonEnabled: boolean
  private readonly paused: boolean
  private readonly agentApi: AgentApiClient | undefined
  private embeddedSidecar: AgySidecarHandle | undefined
  private daemonInitPromise: Promise<AgySidecarHandle | undefined> | undefined
  private recoveryPromise: Promise<boolean> | undefined
  private lastInitReachedLiveDaemon = false
  private closed = false

  constructor(options: AgyMcpServerOptions = {}) {
    this.paths = resolveAgyPaths(options.paths)
    this.daemonSocketPath =
      options.daemonSocketPath?.trim() || process.env.NOEMA_DAEMON_SOCKET?.trim() || undefined
    this.callerDelegationId = process.env.NOEMA_CALLER_DELEGATION_ID?.trim() || undefined
    this.explicitIpcClient = options.ipcClient
    this.ipc = options.ipcClient ?? new WakeupIpcClient(this.paths.socketPath)
    this.defaultSessionId = options.defaultSessionId ?? process.env.ANTIGRAVITY_CONVERSATION_ID
    this.serverVersion = options.serverVersion ?? PACKAGE_VERSION
    this.hasExplicitSocket =
      this.daemonSocketPath !== undefined ||
      options.ipcClient !== undefined ||
      options.paths?.socketPath !== undefined ||
      options.paths?.dataDir !== undefined ||
      process.env.NOEMA_WAKEUP_SOCKET !== undefined ||
      process.env.NOEMA_WAKEUP_DATA_DIR !== undefined
    this.embeddedDaemonEnabled =
      this.daemonSocketPath === undefined && options.embeddedDaemon === true
    this.paused =
      options.paused ??
      (process.env.NOEMA_WAKEUP_PAUSED === '1' || process.env.NOEMA_WAKEUP_PAUSED === 'true')
    this.agentApi = options.agentApi
  }

  /**
   * Ensure a wakeup daemon is reachable when `embeddedDaemon` is enabled:
   * - If an external Sidecar already responds to `health`, keep proxying to it.
   * - Otherwise start an embedded `WakeupService` + IPC server in-process so `agy` CLI
   *   sessions get live timers, streams, Hooks, and `agentapi` wakeups automatically.
   */
  ensureDaemon(): Promise<AgySidecarHandle | undefined> {
    if (!this.embeddedDaemonEnabled || this.closed) {
      return Promise.resolve(undefined)
    }
    if (this.daemonInitPromise !== undefined) {
      return this.daemonInitPromise
    }
    this.daemonInitPromise = this.initEmbeddedDaemonIfNeeded()
    return this.daemonInitPromise
  }

  async close(): Promise<void> {
    this.closed = true
    if (this.recoveryPromise !== undefined) {
      await this.recoveryPromise.catch(() => false)
    }
    if (this.daemonInitPromise !== undefined) {
      await this.daemonInitPromise.catch(() => undefined)
    }
    const sidecar = this.embeddedSidecar
    this.embeddedSidecar = undefined
    if (sidecar !== undefined) {
      await sidecar.stop()
    }
  }

  private recoverDaemonAfterTransportError(): Promise<boolean> {
    if (!this.embeddedDaemonEnabled || this.closed || this.explicitIpcClient !== undefined) {
      return Promise.resolve(false)
    }
    if (this.embeddedSidecar !== undefined) {
      return Promise.resolve(true)
    }
    if (this.recoveryPromise !== undefined) {
      return this.recoveryPromise
    }
    this.recoveryPromise = (async () => {
      try {
        this.lastInitReachedLiveDaemon = false
        this.daemonInitPromise = undefined
        this.ipc = new WakeupIpcClient(this.paths.socketPath)
        const sidecar = await this.ensureDaemon()
        return (
          sidecar !== undefined ||
          this.embeddedSidecar !== undefined ||
          this.lastInitReachedLiveDaemon
        )
      } finally {
        this.recoveryPromise = undefined
      }
    })()
    return this.recoveryPromise
  }

  private async initEmbeddedDaemonIfNeeded(): Promise<AgySidecarHandle | undefined> {
    if (await this.isExternalSidecarAlive()) {
      this.lastInitReachedLiveDaemon = true
      return undefined
    }
    if (this.closed) {
      this.lastInitReachedLiveDaemon = false
      return undefined
    }

    try {
      const sidecar = await startAgySidecar({
        paths: this.paths,
        paused: this.paused,
        ...(this.agentApi === undefined ? {} : { agentApi: this.agentApi }),
      })
      if (this.closed) {
        await sidecar.stop()
        this.lastInitReachedLiveDaemon = false
        return undefined
      }
      this.embeddedSidecar = sidecar
      this.ipc = sidecar.ipc.createDirectClient()
      this.lastInitReachedLiveDaemon = true
      process.stderr.write(
        `[noema-harness] Started embedded wakeup daemon on ${sidecar.paths.socketPath}\n`,
      )
      return sidecar
    } catch (error: unknown) {
      // Another peer MCP process may have won socket election right before us: re-probe
      // once so we proxy to the winning live daemon instead of degrading to offline mode.
      const errCode =
        error !== null &&
        typeof error === 'object' &&
        'code' in error &&
        typeof error.code === 'string'
          ? error.code
          : undefined
      if (errCode === 'EADDRINUSE' && (await this.isExternalSidecarAlive())) {
        this.lastInitReachedLiveDaemon = true
        return undefined
      }
      this.lastInitReachedLiveDaemon = false
      process.stderr.write(
        `[noema-harness] Embedded daemon unavailable (${error instanceof Error ? error.message : String(error)}); continuing with IPC/offline mode\n`,
      )
      return undefined
    }
  }

  private async isExternalSidecarAlive(): Promise<boolean> {
    try {
      await this.ipc.request({ method: 'health' }, HEALTH_PROBE_TIMEOUT_MS)
      return true
    } catch (error: unknown) {
      if (!(error instanceof IpcTransportError)) {
        // Reached a live listener even if health failed unexpectedly
        return true
      }
    }

    const fallbackSocket = defaultHomeSocketPath()
    if (!this.hasExplicitSocket && this.paths.socketPath !== fallbackSocket) {
      const fallbackClient = new WakeupIpcClient(fallbackSocket)
      try {
        await fallbackClient.request({ method: 'health' }, HEALTH_PROBE_TIMEOUT_MS)
        this.ipc = fallbackClient
        return true
      } catch (error: unknown) {
        if (!(error instanceof IpcTransportError)) {
          this.ipc = fallbackClient
          return true
        }
      }
    }

    return false
  }

  async handleMessage(req: JsonRpcRequest): Promise<JsonRpcResponse | null> {
    // Notifications have no `id` and expect no response.
    if (req.id === undefined) {
      return null
    }

    try {
      switch (req.method) {
        case 'initialize': {
          const clientVersion =
            typeof req.params?.protocolVersion === 'string'
              ? req.params.protocolVersion
              : DEFAULT_PROTOCOL_VERSION
          return {
            jsonrpc: '2.0',
            id: req.id,
            result: {
              protocolVersion: clientVersion,
              capabilities: { tools: {} },
              serverInfo: {
                name: '@noegenesis/harness-agy',
                version: this.serverVersion,
              },
            },
          }
        }
        case 'ping':
          return { jsonrpc: '2.0', id: req.id, result: {} }
        case 'tools/list': {
          return {
            jsonrpc: '2.0',
            id: req.id,
            result: {
              tools: harnessToolMetadata.map((s) => ({
                name: s.name,
                description: s.description,
                inputSchema: s.parameters,
              })),
            },
          }
        }
        case 'tools/call': {
          const name = typeof req.params?.name === 'string' ? req.params.name : ''
          const args = req.params?.arguments ?? {}
          if (name.length === 0) {
            return {
              jsonrpc: '2.0',
              id: req.id,
              error: { code: -32602, message: 'tools/call requires a non-empty tool name' },
            }
          }
          try {
            const result = await this.invokeTool(name, args)
            return {
              jsonrpc: '2.0',
              id: req.id,
              result: {
                content: [{ type: 'text', text: JSON.stringify(result) }],
              },
            }
          } catch (error: unknown) {
            return {
              jsonrpc: '2.0',
              id: req.id,
              result: {
                isError: true,
                content: [
                  {
                    type: 'text',
                    text: error instanceof Error ? error.message : String(error),
                  },
                ],
              },
            }
          }
        }
        default:
          return {
            jsonrpc: '2.0',
            id: req.id,
            error: { code: -32601, message: `Method not found: ${req.method}` },
          }
      }
    } catch (error: unknown) {
      return {
        jsonrpc: '2.0',
        id: req.id,
        error: {
          code: -32603,
          message: error instanceof Error ? error.message : String(error),
        },
      }
    }
  }

  private async invokeTool(name: string, args: unknown): Promise<unknown> {
    if (this.closed) {
      throw new Error('AgyMcpHandler is closed')
    }
    if (this.daemonSocketPath !== undefined) {
      return requestDaemon(
        this.daemonSocketPath,
        {
          method: 'tool/call',
          params: {
            name,
            args,
            callerHost: 'agy',
            ...(this.defaultSessionId === undefined ? {} : { sessionId: this.defaultSessionId }),
            ...(this.callerDelegationId === undefined
              ? {}
              : { callerDelegationId: this.callerDelegationId }),
          },
        },
        TOOL_CALL_IPC_TIMEOUT_MS,
      )
    }
    await this.ensureDaemon()
    if (this.closed) {
      throw new Error('AgyMcpHandler is closed')
    }

    const payload = {
      method: 'tool/call' as const,
      params: {
        name,
        args,
        ...(this.defaultSessionId === undefined ? {} : { sessionId: this.defaultSessionId }),
      },
    }

    const attemptedIpc = this.ipc
    try {
      return await attemptedIpc.request(payload, TOOL_CALL_IPC_TIMEOUT_MS)
    } catch (error: unknown) {
      // Only fall back when the Sidecar IPC transport itself is unreachable;
      // never re-execute on remote business/validation errors or execution timeouts.
      if (!(error instanceof IpcTransportError)) {
        throw error
      }
      if (this.closed) {
        throw error
      }

      // Wait for any in-flight recovery triggered by a concurrent tool call before deciding
      // whether to retry on the newly installed live client or initiate recovery ourselves.
      if (this.recoveryPromise !== undefined) {
        await this.recoveryPromise
      }
      if (this.closed) {
        throw error
      }

      if (this.ipc !== attemptedIpc) {
        try {
          return await this.ipc.request(payload, TOOL_CALL_IPC_TIMEOUT_MS)
        } catch (retryError: unknown) {
          if (!(retryError instanceof IpcTransportError)) {
            throw retryError
          }
        }
      } else if (
        this.embeddedDaemonEnabled &&
        this.embeddedSidecar === undefined &&
        this.explicitIpcClient === undefined
      ) {
        const recovered = await this.recoverDaemonAfterTransportError()
        if (recovered) {
          try {
            return await this.ipc.request(payload, TOOL_CALL_IPC_TIMEOUT_MS)
          } catch (retryError: unknown) {
            if (!(retryError instanceof IpcTransportError)) {
              throw retryError
            }
          }
        }
      }

      if (this.closed) {
        throw error
      }

      const fallbackSocket = defaultHomeSocketPath()
      if (!this.hasExplicitSocket && this.paths.socketPath !== fallbackSocket) {
        try {
          return await new WakeupIpcClient(fallbackSocket).request(
            payload,
            TOOL_CALL_IPC_TIMEOUT_MS,
          )
        } catch (fallbackError: unknown) {
          if (!(fallbackError instanceof IpcTransportError)) {
            throw fallbackError
          }
        }
      }

      // Sidecar offline fallback: run directly against the shared JSON state file.
      if (name === 'delegate_spawn' || name === 'delegate_send') {
        throw new Error(
          `Tool "${name}" requires a running noema-harness Sidecar or embedded daemon to host persistent subagent processes`,
        )
      }
      const repo = await JsonFileWakeupRepository.open(this.paths.stateFilePath)
      const fsPort = new LocalFileSystemPort(this.paths.scriptsDir)
      const service = new WakeupService({
        repository: repo,
        runner: new ChildProcessScriptRunner(),
        streamFactory: new ChildProcessStreamFactory(),
        dispatcher: new AgySessionDispatcher(),
        fs: fsPort,
      })
      const delegation = new DelegationService({
        repository: repo,
        wakeupService: service,
        fs: fsPort,
        drivers: createDefaultDelegationDrivers(),
      })
      try {
        const spec = createHarnessToolSpecs(service, delegation).find((s) => s.name === name)
        if (spec === undefined) {
          throw new Error(`Unknown tool "${name}"`)
        }
        return await spec.execute(args, {
          ...(this.defaultSessionId === undefined ? {} : { sessionId: this.defaultSessionId }),
        })
      } finally {
        await delegation.dispose()
        await service.dispose()
      }
    }
  }
}

/**
 * Attach `AgyMcpHandler` to standard newline-delimited MCP stdio streams.
 * Automatically hosts an embedded wakeup daemon when no external Sidecar is running
 * (e.g. `agy` CLI), unless `NOEMA_WAKEUP_EMBEDDED_SIDECAR` is set to `0` or `false`.
 */
export function startStdioMcpServer(options: AgyMcpServerOptions = {}): void {
  const embeddedDaemon =
    options.embeddedDaemon ??
    (process.env.NOEMA_WAKEUP_EMBEDDED_SIDECAR !== '0' &&
      process.env.NOEMA_WAKEUP_EMBEDDED_SIDECAR !== 'false')
  const handler = new AgyMcpHandler({ ...options, embeddedDaemon })
  void handler.ensureDaemon()

  let stopping = false
  const shutdown = async () => {
    if (stopping) return
    stopping = true
    await handler.close()
  }

  process.on('SIGINT', () => {
    void shutdown().finally(() => process.exit(0))
  })
  process.on('SIGTERM', () => {
    void shutdown().finally(() => process.exit(0))
  })
  process.stdin.on('end', () => {
    void shutdown()
  })
  process.stdin.on('close', () => {
    void shutdown()
  })

  process.stdin.setEncoding('utf8')
  let buffer = ''

  process.stdin.on('data', (chunk: string) => {
    buffer += chunk
    let idx = buffer.indexOf('\n')
    while (idx !== -1) {
      const line = buffer.slice(0, idx).trim()
      buffer = buffer.slice(idx + 1)
      if (line.length > 0) {
        let msg: JsonRpcRequest
        try {
          msg = JSON.parse(line) as JsonRpcRequest
        } catch (error: unknown) {
          const parseErr: JsonRpcResponse = {
            jsonrpc: '2.0',
            id: null,
            error: {
              code: -32700,
              message: `Parse error: ${error instanceof Error ? error.message : String(error)}`,
            },
          }
          process.stdout.write(`${JSON.stringify(parseErr)}\n`)
          idx = buffer.indexOf('\n')
          continue
        }
        void handler.handleMessage(msg).then((resp) => {
          if (resp !== null) {
            process.stdout.write(`${JSON.stringify(resp)}\n`)
          }
        })
      }
      idx = buffer.indexOf('\n')
    }
  })
}
