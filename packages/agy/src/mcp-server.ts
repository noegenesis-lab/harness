import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ChildProcessScriptRunner,
  ChildProcessStreamFactory,
  createWakeupToolSpecs,
  JsonFileWakeupRepository,
  LocalFileSystemPort,
  WakeupService,
} from '@noegenesis/harness-core'
import { AgySessionDispatcher } from './agy-dispatcher.js'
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

export interface AgyMcpServerOptions {
  readonly paths?: Partial<AgyPaths>
  readonly ipcClient?: IpcRequester
  readonly defaultSessionId?: string
  readonly serverVersion?: string
}

/**
 * Zero-dependency MCP JSON-RPC 2.0 request handler for Antigravity.
 * Proxies tool calls to the running Sidecar daemon over local IPC, falling back
 * to a direct `JsonFileWakeupRepository`-backed service if the Sidecar is offline.
 */
export class AgyMcpHandler {
  private readonly paths: AgyPaths
  private readonly ipc: IpcRequester
  private readonly defaultSessionId: string | undefined
  private readonly serverVersion: string
  private readonly hasExplicitSocket: boolean

  constructor(options: AgyMcpServerOptions = {}) {
    this.paths = resolveAgyPaths(options.paths)
    this.ipc = options.ipcClient ?? new WakeupIpcClient(this.paths.socketPath)
    this.defaultSessionId = options.defaultSessionId ?? process.env.ANTIGRAVITY_CONVERSATION_ID
    this.serverVersion = options.serverVersion ?? PACKAGE_VERSION
    this.hasExplicitSocket =
      options.ipcClient !== undefined ||
      options.paths?.socketPath !== undefined ||
      options.paths?.dataDir !== undefined ||
      process.env.NOEMA_WAKEUP_SOCKET !== undefined ||
      process.env.NOEMA_WAKEUP_DATA_DIR !== undefined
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
          const specs = createWakeupToolSpecs(null as unknown as WakeupService)
          return {
            jsonrpc: '2.0',
            id: req.id,
            result: {
              tools: specs.map((s) => ({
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
                content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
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
    const payload = {
      method: 'tool/call' as const,
      params: {
        name,
        args,
        ...(this.defaultSessionId === undefined ? {} : { sessionId: this.defaultSessionId }),
      },
    }

    try {
      return await this.ipc.request(payload, 30_000)
    } catch (error: unknown) {
      // Only fall back when the Sidecar IPC transport itself is unreachable;
      // never re-execute on remote business/validation errors or execution timeouts.
      if (!(error instanceof IpcTransportError)) {
        throw error
      }

      const fallbackSocket = defaultHomeSocketPath()
      if (!this.hasExplicitSocket && this.paths.socketPath !== fallbackSocket) {
        try {
          return await new WakeupIpcClient(fallbackSocket).request(payload, 30_000)
        } catch (fallbackError: unknown) {
          if (!(fallbackError instanceof IpcTransportError)) {
            throw fallbackError
          }
        }
      }

      // Sidecar offline fallback: run directly against the shared JSON state file.
      const repo = await JsonFileWakeupRepository.open(this.paths.stateFilePath)
      const service = new WakeupService({
        repository: repo,
        runner: new ChildProcessScriptRunner(),
        streamFactory: new ChildProcessStreamFactory(),
        dispatcher: new AgySessionDispatcher(),
        fs: new LocalFileSystemPort(this.paths.scriptsDir),
      })
      try {
        const spec = createWakeupToolSpecs(service).find((s) => s.name === name)
        if (spec === undefined) {
          throw new Error(`Unknown tool "${name}"`)
        }
        return await spec.execute(args, {
          ...(this.defaultSessionId === undefined ? {} : { sessionId: this.defaultSessionId }),
        })
      } finally {
        await service.dispose()
      }
    }
  }
}

/**
 * Attach `AgyMcpHandler` to standard newline-delimited MCP stdio streams.
 */
export function startStdioMcpServer(options: AgyMcpServerOptions = {}): void {
  const handler = new AgyMcpHandler(options)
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
