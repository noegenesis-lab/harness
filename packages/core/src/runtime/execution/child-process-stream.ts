import { spawn } from 'node:child_process'
import type {
  StreamProcessFactory,
  StreamProcessHandle,
  StreamSpawnRequest,
} from '../../services/ports.js'

const MAX_STREAM_LINE_CHARS = 1_048_576

/**
 * Spawns generic foreground CLI streams (such as `qq-cli event watch --continuous`,
 * `lark-cli event consume`, `fswatch`, or custom scripts) with line-buffered stdout
 * and graceful `SIGINT` shutdown.
 */
export class ChildProcessStreamFactory implements StreamProcessFactory {
  spawn(request: StreamSpawnRequest): StreamProcessHandle {
    const [cmd, ...args] = request.command
    if (cmd === undefined) {
      throw new Error('Stream command must not be empty')
    }

    const child = spawn(cmd, args, {
      cwd: request.cwd,
      env: request.env === undefined ? process.env : { ...process.env, ...request.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    let buffer = ''
    let discardingOversizedLine = false
    let exited = false
    let exitResolve: (() => void) | undefined
    const exitPromise = new Promise<void>((resolve) => {
      exitResolve = resolve
    })

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      if (discardingOversizedLine) {
        const newlineIdx = chunk.indexOf('\n')
        if (newlineIdx === -1) return
        discardingOversizedLine = false
        buffer = chunk.slice(newlineIdx + 1)
      } else {
        buffer += chunk
      }

      const lines = buffer.split(/\r?\n/)
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        request.onLine(line)
      }

      if (buffer.length > MAX_STREAM_LINE_CHARS) {
        request.onStderr(
          `[stream] dropped unterminated stdout line exceeding ${MAX_STREAM_LINE_CHARS} chars\n`,
        )
        buffer = ''
        discardingOversizedLine = true
      }
    })

    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      request.onStderr(chunk)
    })

    child.on('error', (error: Error) => {
      request.onStderr(error.message)
      if (!exited) {
        exited = true
        request.onExit(null, null)
        exitResolve?.()
      }
    })

    child.on('close', (code, signal) => {
      if (buffer.length > 0) {
        request.onLine(buffer)
        buffer = ''
      }
      if (!exited) {
        exited = true
        request.onExit(code, signal)
        exitResolve?.()
      }
    })

    return {
      ...(child.pid === undefined ? {} : { pid: child.pid }),
      async stop(): Promise<void> {
        if (exited) return
        // Prefer SIGINT first so CLIs like `qq-cli event watch --continuous` emit clean shutdown summaries.
        child.kill('SIGINT')
        const escalate = setTimeout(() => {
          if (!exited) child.kill('SIGTERM')
        }, 2_000)
        const force = setTimeout(() => {
          if (!exited) child.kill('SIGKILL')
        }, 4_000)
        escalate.unref?.()
        force.unref?.()
        try {
          await exitPromise
        } finally {
          clearTimeout(escalate)
          clearTimeout(force)
        }
      },
    }
  }
}
