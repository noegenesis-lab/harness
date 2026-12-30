#!/usr/bin/env node
import { lstat, mkdir, stat, unlink } from 'node:fs/promises'
import { createConnection, createServer, type Socket } from 'node:net'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { text } from 'node:stream/consumers'
import { harnessToolMetadata, LfLineSplitter, requestDaemon } from '@noegenesis/harness-core'
import type { CodexHookOutput } from './dispatcher.js'
import {
  type CodexHostHandle,
  type CodexMcpRequest,
  type HookInput,
  startCodexHost,
} from './host.js'

const HOOK_TIMEOUT_MS = 55_000
const SOCKET_PROBE_TIMEOUT_MS = 500

const dir = resolve(process.env.NOEMA_CODEX_DIR ?? join(homedir(), '.noema-wakeup', 'codex'))
const socketPath = join(dir, 'host.sock')
const centralDaemonSocket = process.env.NOEMA_DAEMON_SOCKET?.trim() || undefined
const debugEnabled =
  process.env.NOEMA_CODEX_DEBUG === '1' || process.env.NOEMA_CODEX_DEBUG === 'true'

function isLiveSocket(path: string): Promise<boolean> {
  return new Promise((resolvePromise) => {
    let settled = false
    const done = (alive: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      resolvePromise(alive)
    }
    const socket = createConnection(path)
    const timer = setTimeout(() => done(false), SOCKET_PROBE_TIMEOUT_MS)
    timer.unref?.()
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
  })
}

async function ensurePrivateDir(targetDir: string): Promise<void> {
  await mkdir(targetDir, { recursive: true, mode: 0o700 })
  if (process.platform === 'win32') return
  const info = await stat(targetDir)
  const uid = process.getuid?.()
  if ((uid !== undefined && info.uid !== uid) || (info.mode & 0o077) !== 0) {
    throw new Error(
      `NOEMA_CODEX_DIR (${targetDir}) must be owned by the current user with mode 0700`,
    )
  }
}

async function prepareSocketPath(path: string): Promise<void> {
  let exists = false
  try {
    await lstat(path)
    exists = true
  } catch {
    return
  }
  if (!exists) return
  if (await isLiveSocket(path)) {
    throw new Error(`Another noema-codex daemon is already listening on ${path}`)
  }
  await unlink(path).catch(() => {})
}

async function daemon(): Promise<void> {
  await ensurePrivateDir(dir)
  await prepareSocketPath(socketPath)

  const paused =
    process.env.NOEMA_WAKEUP_PAUSED === '1' || process.env.NOEMA_WAKEUP_PAUSED === 'true'
  const sockets = new Set<Socket>()
  const inFlight = new Set<Promise<void>>()
  let hostReady: Promise<CodexHostHandle>

  const server = createServer({ allowHalfOpen: true }, (socket) => {
    const requests = new Set<Promise<void>>()
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => socket.destroy())

    const handle = async (line: string) => {
      let parsed: unknown
      try {
        parsed = JSON.parse(line)
      } catch {
        if (!socket.destroyed) {
          socket.write(
            '{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Parse error"}}\n',
          )
        }
        return
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        if (!socket.destroyed) {
          socket.write(
            '{"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"Invalid request"}}\n',
          )
        }
        return
      }

      const host = await hostReady
      if ('hook_event_name' in parsed) {
        const message = parsed as HookInput
        const response: CodexHookOutput = await host.hook(message)
        if (!socket.destroyed) {
          socket.write(`${JSON.stringify(response)}\n`)
          return
        }
        // If a Stop hook client timed out while a continuation was captured, fall back to
        // out-of-band queueing so the wakeup is never silently dropped.
        if (
          message.hook_event_name === 'Stop' &&
          typeof message.session_id === 'string' &&
          message.session_id.trim().length > 0 &&
          response.decision === 'block' &&
          typeof response.reason === 'string' &&
          response.reason.length > 0
        ) {
          void host.dispatcher
            .enqueueFallback(message.session_id.trim(), response.reason)
            .catch((error: unknown) => {
              console.error(
                `[noema-codex] Stop hook fallback enqueue failed: ${error instanceof Error ? error.message : String(error)}`,
              )
            })
        }
        return
      }

      if (!('method' in parsed) || typeof (parsed as { method?: unknown }).method !== 'string') {
        if (!socket.destroyed) {
          socket.write(
            '{"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"Invalid request"}}\n',
          )
        }
        return
      }

      const response = await host.handleMessage(parsed as CodexMcpRequest)
      if (response !== null && !socket.destroyed) {
        socket.write(`${JSON.stringify(response)}\n`)
      }
    }

    const splitter = new LfLineSplitter((line) => {
      const task = handle(line).catch((error: unknown) => {
        console.error(error)
        socket.destroy()
      })
      inFlight.add(task)
      requests.add(task)
      void task.finally(() => {
        inFlight.delete(task)
        requests.delete(task)
      })
    })

    socket.on('data', (chunk: Buffer) => splitter.push(chunk))
    socket.on('end', () => {
      splitter.flush()
      void Promise.allSettled(requests).finally(() => {
        if (!socket.destroyed) socket.end()
      })
    })
  })

  // Claim the socket before loading persisted state or starting timers/subprocesses.
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(socketPath, () => {
      server.off('error', rejectListen)
      resolveListen()
    })
  })

  hostReady = startCodexHost({ dataDir: dir, paused })

  let stopping = false
  const shutdown = async () => {
    if (stopping) return
    stopping = true
    const serverClosed = new Promise<void>((resolveClose) => server.close(() => resolveClose()))
    for (const socket of sockets) socket.destroy()
    await Promise.allSettled(inFlight)
    const host = await hostReady.catch(() => undefined)
    if (host !== undefined) {
      await host.stop()
    }
    await serverClosed
    await unlink(socketPath).catch(() => {})
  }

  try {
    await hostReady
  } catch (error) {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
    await unlink(socketPath).catch(() => {})
    throw error
  }

  process.once('SIGINT', () => {
    void shutdown().finally(() => process.exit(0))
  })
  process.once('SIGTERM', () => {
    void shutdown().finally(() => process.exit(0))
  })
  console.error(`[noema-codex] Daemon listening on ${socketPath}`)
}

function connectMcp(): Socket {
  const socket = createConnection(socketPath)
  socket.on('error', (error: Error) => {
    console.error(`[noema-codex] Cannot reach daemon at ${socketPath}: ${error.message}`)
    console.error('Start the daemon in another terminal with: noema-codex daemon')
    process.exitCode = 1
    process.stdin.pause()
  })
  socket.on('close', () => process.stdin.pause())
  return socket
}

async function runCentralDaemonMcpProxy(daemonSocketPath: string): Promise<void> {
  const callerDelegationId = process.env.NOEMA_CALLER_DELEGATION_ID?.trim() || undefined
  const defaultSessionId = process.env.NOEMA_PARENT_SESSION_ID?.trim() || undefined
  const write = (msg: Record<string, unknown>) => {
    process.stdout.write(`${JSON.stringify(msg)}\n`)
  }
  const rl = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY })
  for await (const line of rl) {
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    let req: { id?: number | string | null; method?: string; params?: Record<string, unknown> }
    try {
      req = JSON.parse(trimmed) as typeof req
    } catch {
      continue
    }
    if (req.method === 'initialize') {
      write({
        jsonrpc: '2.0',
        id: req.id,
        result: {
          protocolVersion:
            typeof req.params?.protocolVersion === 'string'
              ? req.params.protocolVersion
              : '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: '@noegenesis/harness-codex', version: '0.1.0' },
        },
      })
      continue
    }
    if (req.method === 'notifications/initialized' || req.method === 'initialized') continue
    if (req.method === 'tools/list') {
      write({
        jsonrpc: '2.0',
        id: req.id,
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
      const name = typeof req.params?.name === 'string' ? req.params.name : ''
      const args = req.params?.arguments ?? {}
      const meta = (req.params?._meta ?? {}) as {
        threadId?: unknown
        'x-codex-turn-metadata'?: { thread_id?: unknown }
      }
      const sessionId =
        (typeof meta.threadId === 'string' && meta.threadId.trim().length > 0
          ? meta.threadId.trim()
          : undefined) ??
        (typeof meta['x-codex-turn-metadata']?.thread_id === 'string' &&
        meta['x-codex-turn-metadata'].thread_id.trim().length > 0
          ? meta['x-codex-turn-metadata'].thread_id.trim()
          : undefined) ??
        defaultSessionId
      try {
        const result = await requestDaemon(
          daemonSocketPath,
          {
            method: 'tool/call',
            params: {
              name,
              args,
              callerHost: 'codex',
              ...(sessionId === undefined ? {} : { sessionId }),
              ...(callerDelegationId === undefined ? {} : { callerDelegationId }),
            },
          },
          40_000,
        )
        write({
          jsonrpc: '2.0',
          id: req.id,
          result: { content: [{ type: 'text', text: JSON.stringify(result) }] },
        })
      } catch (error: unknown) {
        write({
          jsonrpc: '2.0',
          id: req.id,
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
    if (req.id !== undefined) {
      write({
        jsonrpc: '2.0',
        id: req.id,
        error: { code: -32601, message: `Method not found: ${req.method ?? ''}` },
      })
    }
  }
}

async function hook(): Promise<void> {
  const raw = (await text(process.stdin)).trim()
  if (!raw) {
    process.stdout.write('{}\n')
    return
  }

  let parsed: HookInput
  try {
    const value = JSON.parse(raw) as unknown
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      process.stdout.write('{}\n')
      return
    }
    parsed = value as HookInput
  } catch {
    process.stdout.write('{}\n')
    return
  }

  const { hook_event_name, session_id, stop_hook_active } = parsed
  if (hook_event_name !== 'UserPromptSubmit' && hook_event_name !== 'Stop') {
    process.stdout.write('{}\n')
    return
  }

  if (centralDaemonSocket !== undefined) {
    if (
      hook_event_name === 'Stop' &&
      typeof session_id === 'string' &&
      session_id.trim().length > 0
    ) {
      try {
        await requestDaemon(
          centralDaemonSocket,
          {
            method: stop_hook_active === true ? 'session/release-locks' : 'session/turn-end',
            params: { sessionId: session_id.trim() },
          },
          12_000,
        )
      } catch {
        // Fail open when central daemon is offline.
      }
    }
    process.stdout.write('{}\n')
    return
  }

  await new Promise<void>((resolveHook) => {
    let settled = false
    const finish = (output: string) => {
      if (settled) return
      settled = true
      process.stdout.write(`${output}\n`)
      socket.destroy()
      resolveHook()
    }

    const socket = createConnection(socketPath)
    socket.setTimeout(HOOK_TIMEOUT_MS, () => {
      if (debugEnabled) {
        console.error(`[noema-codex] Hook ${String(hook_event_name)} timed out; failing open`)
      }
      finish('{}')
    })

    const splitter = new LfLineSplitter((line) => {
      finish(line || '{}')
    })

    socket.on('connect', () => {
      socket.write(`${JSON.stringify({ hook_event_name, session_id, stop_hook_active })}\n`)
    })
    socket.on('data', (chunk: Buffer) => splitter.push(chunk))
    socket.on('end', () => {
      splitter.flush()
      finish('{}')
    })
    socket.on('error', (error: Error) => {
      if (debugEnabled) {
        console.error(`[noema-codex] Hook failed open (${error.message})`)
      }
      finish('{}')
    })
  })
}

async function main(): Promise<void> {
  switch (process.argv[2]) {
    case 'daemon':
      await daemon()
      break
    case 'hook':
      await hook()
      break
    case 'mcp':
      if (centralDaemonSocket !== undefined) {
        await runCentralDaemonMcpProxy(centralDaemonSocket)
      } else {
        process.stdin.pipe(connectMcp()).pipe(process.stdout)
      }
      break
    default:
      console.error('Usage: noema-codex daemon | mcp | hook')
      process.exitCode = 1
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
