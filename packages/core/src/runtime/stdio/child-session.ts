import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process'

export const DEFAULT_MAX_STDERR_TAIL_BYTES = 4_096

export function appendStderrTail(
  existing: string,
  chunk: string,
  maxBytes = DEFAULT_MAX_STDERR_TAIL_BYTES,
): string {
  const combined = existing + chunk
  if (combined.length <= maxBytes) return combined
  return combined.slice(combined.length - maxBytes)
}

export interface StdioChildSessionOptions {
  readonly bin: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly env: NodeJS.ProcessEnv
  readonly maxStderrTailBytes?: number
  readonly onStdoutChunk?: (chunk: Buffer) => void
  readonly onExit?: (info: {
    readonly code: number | null
    readonly signal: string | null
    readonly stderrTail: string
    readonly expectedClose: boolean
  }) => void
}

/**
 * Shared subprocess lifecycle primitive for stdio-backed delegation drivers.
 * Owns spawning, stdin EPIPE protection, bounded stderr tail capture, once-only exit
 * settlement across `error` + `close`, and graceful `SIGTERM` -> `SIGKILL` escalation.
 */
export class StdioChildSession {
  readonly child: ChildProcessWithoutNullStreams
  readonly exited: Promise<{ readonly code: number | null; readonly signal: string | null }>

  private _stderrTail = ''
  private _closed = false
  private _exitExpected = false
  private _exited = false

  constructor(options: StdioChildSessionOptions) {
    const maxStderrBytes = options.maxStderrTailBytes ?? DEFAULT_MAX_STDERR_TAIL_BYTES
    const child = spawn(options.bin, options.args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    this.child = child

    child.stdin.on('error', () => {
      // Prevent unhandled EPIPE if the child exits mid-write.
    })

    if (options.onStdoutChunk !== undefined) {
      child.stdout.on('data', options.onStdoutChunk)
    }

    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      this._stderrTail = appendStderrTail(this._stderrTail, chunk, maxStderrBytes)
    })

    this.exited = new Promise((resolve) => {
      const finish = (code: number | null, signal: string | null) => {
        if (this._exited) return
        this._exited = true
        const expectedClose = this._closed || this._exitExpected
        this._closed = true
        options.onExit?.({
          code,
          signal,
          stderrTail: this._stderrTail,
          expectedClose,
        })
        resolve({ code, signal })
      }
      child.on('error', (error: Error) => {
        this._stderrTail = appendStderrTail(this._stderrTail, `\n${error.message}`, maxStderrBytes)
        finish(null, null)
      })
      child.on('close', (code, signal) => finish(code, signal))
    })
  }

  get closed(): boolean {
    return this._closed
  }

  get stderrTail(): string {
    return this._stderrTail
  }

  get stdinWritable(): boolean {
    return !this._closed && !this._exited && this.child.stdin.writable && !this.child.killed
  }

  /**
   * Marks subsequent process exit as expected without blocking stdin writes yet
   * (used before sending a protocol-level close RPC so fast-exiting children do not
   * trigger an unexpected `onExit`).
   */
  expectExit(): void {
    this._exitExpected = true
  }

  markClosing(): void {
    this._closed = true
    this._exitExpected = true
  }

  writeRaw(data: string, label = 'stdio'): void {
    if (!this.stdinWritable) {
      throw new Error(`${label} stdin is not writable`)
    }
    this.child.stdin.write(data)
  }

  endStdin(): void {
    try {
      this.child.stdin.end()
    } catch {
      // Ignore already-closed stdin.
    }
  }

  kill(signal: NodeJS.Signals): void {
    try {
      this.child.kill(signal)
    } catch {
      // Process may already have exited.
    }
  }

  /**
   * Immediately sends `SIGTERM`, escalating to `SIGKILL` after `graceMs`, and awaits exit.
   */
  async forceTerminate(graceMs = 1_500): Promise<void> {
    this._closed = true
    this.kill('SIGTERM')
    const hardTimer = setTimeout(() => {
      this.kill('SIGKILL')
    }, graceMs)
    hardTimer.unref?.()
    try {
      await this.exited.catch(() => {})
    } finally {
      clearTimeout(hardTimer)
    }
  }

  /**
   * Ends stdin, waits up to `graceMs` for natural exit, then escalates `SIGTERM` -> `SIGKILL`.
   */
  async gracefulClose(graceMs = 3_000, hardKillAfterTermMs = 1_000): Promise<void> {
    this._closed = true
    this.endStdin()
    if (this._exited) return
    const termTimer = setTimeout(() => {
      this.kill('SIGTERM')
      const hardTimer = setTimeout(() => {
        this.kill('SIGKILL')
      }, hardKillAfterTermMs)
      hardTimer.unref?.()
    }, graceMs)
    termTimer.unref?.()
    try {
      await this.exited
    } finally {
      clearTimeout(termTimer)
    }
  }
}
