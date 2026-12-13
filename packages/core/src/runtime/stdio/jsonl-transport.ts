import type { StdioChildSession } from './child-session.js'
import { LfLineSplitter } from './jsonl-stream-parser.js'

/**
 * Strict LF-framed JSON-object transport over a `StdioChildSession`.
 */
export class JsonlTransport {
  private readonly splitter: LfLineSplitter

  constructor(
    private readonly session: StdioChildSession,
    private readonly label: string,
    onRecord: (record: Record<string, unknown>) => void,
  ) {
    this.splitter = new LfLineSplitter((line) => {
      let parsed: unknown
      try {
        parsed = JSON.parse(line)
      } catch {
        return
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return
      onRecord(parsed as Record<string, unknown>)
    })
  }

  push(chunk: Buffer | string): void {
    this.splitter.push(chunk)
  }

  flush(): void {
    this.splitter.flush()
  }

  send(payload: Record<string, unknown>): void {
    this.session.writeRaw(`${JSON.stringify(payload)}\n`, this.label)
  }

  trySend(payload: Record<string, unknown>): boolean {
    if (!this.session.stdinWritable) return false
    try {
      this.send(payload)
      return true
    } catch {
      return false
    }
  }
}
