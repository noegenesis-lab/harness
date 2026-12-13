import { spawn } from 'node:child_process'
import { extname } from 'node:path'
import type { ScriptSource } from '../../domain/types.js'
import type {
  ScriptExecutionRequest,
  ScriptExecutionResult,
  ScriptRunner,
} from '../../services/ports.js'

const JS_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts'])
const MAX_STDERR_BYTES = 65_536

function resolveCommand(source: ScriptSource): {
  command: string
  args: string[]
  useElectronAsNode: boolean
} {
  if (source.kind === 'command') {
    const [cmd, ...rest] = source.command
    if (cmd === undefined) throw new Error('Script command must not be empty')
    return { command: cmd, args: rest, useElectronAsNode: false }
  }

  if (source.runtime !== undefined && source.runtime.trim().length > 0) {
    return { command: source.runtime, args: [source.path], useElectronAsNode: false }
  }

  const ext = extname(source.path).toLowerCase()
  if (JS_EXTENSIONS.has(ext)) {
    const isElectron = typeof process.versions.electron === 'string'
    return {
      command: process.execPath,
      args: [source.path],
      useElectronAsNode: isElectron,
    }
  }
  if (ext === '.py') {
    return { command: 'python3', args: [source.path], useElectronAsNode: false }
  }
  if (ext === '.sh') {
    return {
      command: process.platform === 'win32' ? 'bash' : '/bin/bash',
      args: [source.path],
      useElectronAsNode: false,
    }
  }
  // Executable script with shebang or binary
  return { command: source.path, args: [], useElectronAsNode: false }
}

/**
 * Executes arbitrary Agent scripts via child processes with JSON stdin -> stdout.
 * Supports JS/TS (reusing host Node/Electron runtime), Python, Shell, or any executable CLI.
 */
export class ChildProcessScriptRunner implements ScriptRunner {
  async run(request: ScriptExecutionRequest): Promise<ScriptExecutionResult> {
    const startedAt = Date.now()
    if (request.signal?.aborted) {
      return {
        exitCode: null,
        stdout: '',
        stderr: 'Aborted before script execution',
        timedOut: false,
        durationMs: 0,
      }
    }
    const { command, args, useElectronAsNode } = resolveCommand(request.source)
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...(useElectronAsNode ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
    }

    return new Promise<ScriptExecutionResult>((resolve) => {
      const child = spawn(command, args, {
        cwd: request.source.cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
      })

      let stdoutBytes = 0
      let stderrBytes = 0
      const stdoutChunks: Buffer[] = []
      const stderrChunks: Buffer[] = []
      let timedOut = false
      let settled = false

      const finish = (exitCode: number | null) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        request.signal?.removeEventListener('abort', onAbort)
        resolve({
          exitCode,
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stderr: Buffer.concat(stderrChunks).toString('utf8'),
          timedOut,
          durationMs: Math.max(0, Date.now() - startedAt),
        })
      }

      const killChild = () => {
        if (settled) return
        child.kill('SIGTERM')
        const hardKill = setTimeout(() => {
          if (!settled) child.kill('SIGKILL')
        }, 1_500)
        hardKill.unref?.()
      }

      const onAbort = () => {
        killChild()
      }

      request.signal?.addEventListener('abort', onAbort, { once: true })

      const timer = setTimeout(() => {
        timedOut = true
        killChild()
      }, request.timeoutMs)
      timer.unref?.()

      child.stdout.on('data', (chunk: Buffer) => {
        if (stdoutBytes >= request.maxStdoutBytes) return
        const remaining = request.maxStdoutBytes - stdoutBytes
        const slice = chunk.length <= remaining ? chunk : chunk.subarray(0, remaining)
        stdoutChunks.push(slice)
        stdoutBytes += slice.length
      })

      child.stderr.on('data', (chunk: Buffer) => {
        if (stderrBytes >= MAX_STDERR_BYTES) return
        const remaining = MAX_STDERR_BYTES - stderrBytes
        const slice = chunk.length <= remaining ? chunk : chunk.subarray(0, remaining)
        stderrChunks.push(slice)
        stderrBytes += slice.length
      })

      child.on('error', (error: Error) => {
        stderrChunks.push(Buffer.from(error.message, 'utf8'))
        finish(null)
      })

      child.on('close', (code) => {
        finish(code)
      })

      child.stdin.on('error', () => {
        // Ignore EPIPE when a script exits before consuming stdin.
      })
      child.stdin.end(request.stdinJson, 'utf8')
    })
  }
}
