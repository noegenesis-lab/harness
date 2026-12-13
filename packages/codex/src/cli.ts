#!/usr/bin/env node
import { lstat, mkdir, stat, unlink } from 'node:fs/promises'
import { createConnection, createServer, type Socket } from 'node:net'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { text } from 'node:stream/consumers'
import { LfLineSplitter } from '@noegenesis/harness-core'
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
      process.stdin.pipe(connectMcp()).pipe(process.stdout)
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
