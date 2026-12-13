import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ChildProcessScriptRunner,
  ChildProcessStreamFactory,
  createDefaultDelegationDrivers,
  createHarnessToolSpecs,
  type DelegationDriver,
  DelegationService,
  JsonFileWakeupRepository,
  LocalFileSystemPort,
  type Logger,
  type WakeupPluginConfig,
  WakeupService,
} from '@noegenesis/harness-core'
import { type CodexEnqueueFn, type CodexHookOutput, CodexSessionDispatcher } from './dispatcher.js'

const DEFAULT_PROTOCOL_VERSION = '2025-06-18'

function readPackageMeta(): { readonly name: string; readonly version: string } {
  try {
    const dir = dirname(fileURLToPath(import.meta.url))
    const raw = readFileSync(join(dir, '..', 'package.json'), 'utf8')
    const pkg = JSON.parse(raw) as { name?: unknown; version?: unknown }
    return {
      name:
        typeof pkg.name === 'string' && pkg.name.length > 0
          ? pkg.name
          : '@noegenesis/harness-codex',
      version: typeof pkg.version === 'string' && pkg.version.length > 0 ? pkg.version : '0.0.0',
    }
  } catch {
    return { name: '@noegenesis/harness-codex', version: '0.0.0' }
  }
}

const PACKAGE_META = readPackageMeta()

export interface CodexHostOptions extends WakeupPluginConfig {
  readonly dataDir: string
  readonly codexBin?: string
  readonly enqueue?: CodexEnqueueFn
  readonly drivers?: readonly DelegationDriver[]
  readonly logger?: Logger
}

export interface CodexMcpRequest {
  readonly jsonrpc?: string
  readonly id?: number | string | null
  readonly method: string
  readonly params?: {
    readonly name?: unknown
    readonly arguments?: Record<string, unknown>
    readonly protocolVersion?: unknown
    readonly _meta?: {
      readonly threadId?: unknown
      readonly 'x-codex-turn-metadata'?: { readonly thread_id?: unknown }
    }
  }
}

export interface HookInput {
  readonly hook_event_name?: unknown
  readonly session_id?: unknown
  readonly stop_hook_active?: unknown
}

export interface CodexHostHandle {
  handleMessage(request: CodexMcpRequest): Promise<Record<string, unknown> | null>
  hook(input: HookInput): Promise<CodexHookOutput>
  stop(): Promise<void>
  readonly service: WakeupService
  readonly delegation: DelegationService
  readonly dispatcher: CodexSessionDispatcher
}

function extractThreadId(
  meta: NonNullable<CodexMcpRequest['params']>['_meta'],
): string | undefined {
  const candidates = [meta?.threadId, meta?.['x-codex-turn-metadata']?.thread_id]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return candidate.trim()
    }
  }
  return undefined
}

export async function startCodexHost(options: CodexHostOptions): Promise<CodexHostHandle> {
  const repository = await JsonFileWakeupRepository.open(join(options.dataDir, 'state.json'))
  const dispatcher = new CodexSessionDispatcher(repository, options.enqueue, {
    ...(options.codexBin === undefined ? {} : { codexBin: options.codexBin }),
  })
  const fs = new LocalFileSystemPort(options.defaultScriptsDir ?? join(options.dataDir, 'scripts'))
  const service = new WakeupService({
    repository,
    fs,
    dispatcher,
    runner: new ChildProcessScriptRunner(),
    streamFactory: new ChildProcessStreamFactory(),
    config: options,
    ...(options.logger === undefined ? {} : { logger: options.logger }),
  })
  const delegation = new DelegationService({
    repository,
    fs,
    wakeupService: service,
    drivers: options.drivers ?? createDefaultDelegationDrivers(),
    ...(options.logger === undefined ? {} : { logger: options.logger }),
  })
  const specs = createHarnessToolSpecs(service, delegation)

  const stop = async () => {
    await delegation.dispose()
    await service.dispose()
  }

  try {
    await service.start()
    await delegation.start()
  } catch (error) {
    await stop()
    throw error
  }

  async function hook(input: HookInput): Promise<CodexHookOutput> {
    const threadId = typeof input.session_id === 'string' ? input.session_id.trim() : ''
    if (!threadId) return {}
    if (input.hook_event_name === 'UserPromptSubmit') {
      return dispatcher.drainInjections(threadId)
    }
    if (input.hook_event_name !== 'Stop') return {}
    if (input.stop_hook_active === true) {
      service.releaseTurnEndLocks(threadId)
      return {}
    }
    return dispatcher.onStop(threadId, () => service.onSessionTurnEnd(threadId))
  }

  async function handleMessage({
    id,
    method,
    params,
  }: CodexMcpRequest): Promise<Record<string, unknown> | null> {
    if (id === undefined) return null
    const reply = { jsonrpc: '2.0', id }
    switch (method) {
      case 'initialize':
        return {
          ...reply,
          result: {
            protocolVersion:
              typeof params?.protocolVersion === 'string'
                ? params.protocolVersion
                : DEFAULT_PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: PACKAGE_META,
          },
        }
      case 'ping':
        return { ...reply, result: {} }
      case 'tools/list':
        return {
          ...reply,
          result: {
            tools: specs.map((spec) => ({
              name: spec.name,
              description: spec.description,
              inputSchema: spec.parameters,
            })),
          },
        }
      case 'tools/call': {
        const toolName = typeof params?.name === 'string' ? params.name : ''
        if (!toolName) {
          return {
            ...reply,
            error: { code: -32602, message: 'tools/call requires a non-empty tool name' },
          }
        }
        try {
          const spec = specs.find((s) => s.name === toolName)
          if (spec === undefined) {
            throw new Error(`Unknown tool: ${toolName}`)
          }
          const args = params?.arguments ?? {}
          if (
            spec.name === 'wakeup_rule_put' &&
            (args.target as { kind?: string } | undefined)?.kind === 'new'
          ) {
            throw new Error(
              'Codex requires an existing thread; omit target to bind to the current thread.',
            )
          }
          const sessionId = extractThreadId(params?._meta)
          const result = await spec.execute(args, sessionId === undefined ? {} : { sessionId })
          return {
            ...reply,
            result: { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] },
          }
        } catch (error: unknown) {
          return {
            ...reply,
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
        return { ...reply, error: { code: -32601, message: `Method not found: ${method}` } }
    }
  }

  return { handleMessage, hook, stop, service, delegation, dispatcher }
}
