import {
  ChildProcessScriptRunner,
  ChildProcessStreamFactory,
  createWakeupToolSpecs,
  JsonFileWakeupRepository,
  LocalFileSystemPort,
  WakeupService,
} from '@noegenesis/harness-core'
import { AgySessionDispatcher } from './agy-dispatcher.js'
import { type IpcRequester, WakeupIpcClient } from './ipc.js'
import { type AgyPaths, resolveAgyPaths } from './paths.js'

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

  constructor(options: AgyMcpServerOptions = {}) {
    this.paths = resolveAgyPaths(options.paths)
    this.ipc = options.ipcClient ?? new WakeupIpcClient(this.paths.socketPath)
    this.defaultSessionId = options.defaultSessionId ?? process.env.ANTIGRAVITY_CONVERSATION_ID
    this.serverVersion = options.serverVersion ?? '0.0.0'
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
          const result = await this.invokeTool(name, args)
          return {
            jsonrpc: '2.0',
            id: req.id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
            },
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

  private async invokeTool(name: string, args: unknown): Promise<unknown> {
    try {
      return await this.ipc.request(
        {
          method: 'tool/call',
          params: {
            name,
            args,
            ...(this.defaultSessionId === undefined ? {} : { sessionId: this.defaultSessionId }),
          },
        },
        30_000,
      )
    } catch {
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
      if (line.length > 0 && !line.startsWith('Content-Length:')) {
        try {
          const msg = JSON.parse(line) as JsonRpcRequest
          void handler.handleMessage(msg).then((resp) => {
            if (resp !== null) {
              process.stdout.write(`${JSON.stringify(resp)}\n`)
            }
          })
        } catch {
          // Ignore non-JSON header lines cleanly
        }
      }
      idx = buffer.indexOf('\n')
    }
  })
}
