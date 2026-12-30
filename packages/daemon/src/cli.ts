#!/usr/bin/env node
import { createInterface } from 'node:readline'
import { harnessToolMetadata } from '@noegenesis/harness-core'
import { startCentralDaemon } from './daemon.js'
import { DaemonIpcClient } from './ipc-client.js'
import { DEFAULT_HTTP_HOST, DEFAULT_HTTP_PORT, resolveDaemonPaths } from './paths.js'
import { openDaemonStore, resolveStorageConfig } from './storage-factory.js'
import type { DaemonStorageBackend } from './storage-port.js'

const TOOL_CALL_TIMEOUT_MS = 40_000

function getFlagValue(args: readonly string[], name: string): string | undefined {
  const idx = args.indexOf(name)
  if (idx === -1) return undefined
  return args[idx + 1]
}

async function runMcpProxy(socketPath: string): Promise<void> {
  const client = new DaemonIpcClient(socketPath)
  const callerDelegationId = process.env.NOEMA_CALLER_DELEGATION_ID?.trim() || undefined
  const callerHost = process.env.NOEMA_CALLER_HOST?.trim() || undefined
  const defaultSessionId = process.env.NOEMA_PARENT_SESSION_ID?.trim() || undefined

  const writeMsg = (msg: Record<string, unknown>) => {
    process.stdout.write(`${JSON.stringify(msg)}\n`)
  }

  const rl = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY })
  for await (const line of rl) {
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    let req: { id?: number | string; method?: string; params?: Record<string, unknown> }
    try {
      req = JSON.parse(trimmed) as typeof req
    } catch {
      continue
    }
    const id = req.id
    if (req.method === 'initialize') {
      writeMsg({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'noema-daemon-mcp', version: '0.1.0' },
        },
      })
      continue
    }
    if (req.method === 'notifications/initialized' || req.method === 'initialized') {
      continue
    }
    if (req.method === 'tools/list') {
      writeMsg({
        jsonrpc: '2.0',
        id,
        result: {
          tools: harnessToolMetadata.map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: t.parameters,
          })),
        },
      })
      continue
    }
    if (req.method === 'tools/call') {
      const name = String(req.params?.name ?? '')
      const toolArgs = req.params?.arguments ?? {}
      const meta = (req.params?._meta ?? {}) as Record<string, unknown>
      const sessionId =
        (typeof meta.threadId === 'string' ? meta.threadId : undefined) ??
        (typeof meta.sessionId === 'string' ? meta.sessionId : undefined) ??
        defaultSessionId
      try {
        const result = await client.request(
          {
            method: 'tool/call',
            params: {
              name,
              args: toolArgs,
              ...(sessionId === undefined ? {} : { sessionId }),
              ...(callerDelegationId === undefined ? {} : { callerDelegationId }),
              ...(callerHost === undefined ? {} : { callerHost }),
            },
          },
          TOOL_CALL_TIMEOUT_MS,
        )
        writeMsg({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(result) }],
          },
        })
      } catch (error: unknown) {
        writeMsg({
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [
              { type: 'text', text: error instanceof Error ? error.message : String(error) },
            ],
          },
        })
      }
      continue
    }
    if (id !== undefined) {
      writeMsg({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${req.method ?? ''}` },
      })
    }
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const cmd = args[0]
  const sub = args[1]

  const dataDir = getFlagValue(args, '--data-dir')
  const socketOverride = getFlagValue(args, '--socket')
  const dbPath = getFlagValue(args, '--db')
  const storageFlag = getFlagValue(args, '--storage') as DaemonStorageBackend | undefined
  const tursoUrl = getFlagValue(args, '--turso-url')
  const tursoAuthToken = getFlagValue(args, '--turso-auth-token')
  const portFlag = getFlagValue(args, '--port')
  const hostFlag = getFlagValue(args, '--host')

  const paths = resolveDaemonPaths({
    ...(dataDir === undefined ? {} : { dataDir }),
    ...(dbPath === undefined ? {} : { dbPath }),
    ...(socketOverride === undefined ? {} : { socketPath: socketOverride }),
  })

  if (cmd === 'mcp') {
    await runMcpProxy(paths.socketPath)
    return
  }

  if (cmd === 'daemon' && sub === 'start') {
    const storage = resolveStorageConfig(paths, process.env, {
      ...(storageFlag === undefined ? {} : { backend: storageFlag }),
      ...(dbPath === undefined ? {} : { dbPath }),
      ...(tursoUrl === undefined ? {} : { tursoUrl }),
      ...(tursoAuthToken === undefined ? {} : { tursoAuthToken }),
    })
    const port = portFlag !== undefined ? Number(portFlag) : DEFAULT_HTTP_PORT
    const host = hostFlag ?? DEFAULT_HTTP_HOST

    let shutdownPromise: Promise<void> | undefined
    const triggerShutdown = () => {
      if (shutdownPromise !== undefined) return shutdownPromise
      shutdownPromise = daemon.stop().then(() => process.exit(0))
      return shutdownPromise
    }
    const daemon = await startCentralDaemon({
      paths,
      storage,
      http: { host, port },
      onRequestStop: () => {
        void triggerShutdown()
      },
      logger: {
        info: (m) => process.stderr.write(`[noema] ${m}\n`),
        warn: (m) => process.stderr.write(`[noema:warn] ${m}\n`),
        error: (m) => process.stderr.write(`[noema:err] ${m}\n`),
      },
    })
    process.stderr.write(
      `[noema] daemon listening (backend=${daemon.store.backend}, socket=${daemon.paths.socketPath}, http=${daemon.httpUrl ?? 'disabled'})\n`,
    )
    const handleSignal = () => {
      void triggerShutdown()
    }
    process.once('SIGINT', handleSignal)
    process.once('SIGTERM', handleSignal)
    return
  }

  if (cmd === 'daemon' && sub === 'status') {
    const client = new DaemonIpcClient(paths.socketPath)
    const health = await client.request({ method: 'health' }, 3_000)
    process.stdout.write(`${JSON.stringify(health)}\n`)
    return
  }

  if (cmd === 'daemon' && sub === 'stop') {
    const client = new DaemonIpcClient(paths.socketPath)
    const resp = await client.request({ method: 'daemon/stop' }, 5_000)
    process.stdout.write(`${JSON.stringify(resp)}\n`)
    return
  }

  if (cmd === 'daemon' && sub === 'import-state') {
    const stateFile = args[2]
    if (!stateFile) {
      throw new Error(
        'Usage: noema daemon import-state <state.json> [--data-dir <dir>] [--storage sqlite|turso]',
      )
    }
    const storage = resolveStorageConfig(paths, process.env, {
      ...(storageFlag === undefined ? {} : { backend: storageFlag }),
      ...(dbPath === undefined ? {} : { dbPath }),
      ...(tursoUrl === undefined ? {} : { tursoUrl }),
      ...(tursoAuthToken === undefined ? {} : { tursoAuthToken }),
    })
    const store = await openDaemonStore(storage)
    try {
      const summary = await store.importFromStateJson(stateFile)
      process.stdout.write(`${JSON.stringify({ backend: store.backend, imported: summary })}\n`)
    } finally {
      await store.close()
    }
    return
  }

  process.stderr.write(
    'Usage:\n' +
      '  noema daemon start [--data-dir <dir>] [--storage sqlite|turso] [--db <path>] [--turso-url <url>] [--host <ip>] [--port <n>]\n' +
      '  noema daemon status [--data-dir <dir>] [--socket <path>]\n' +
      '  noema daemon stop [--data-dir <dir>] [--socket <path>]\n' +
      '  noema daemon import-state <state.json> [--data-dir <dir>] [--storage sqlite|turso]\n' +
      '  noema mcp [--socket <path>]\n',
  )
  process.exitCode = 1
}

main().catch((error: unknown) => {
  process.stderr.write(`[noema:err] ${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
})
