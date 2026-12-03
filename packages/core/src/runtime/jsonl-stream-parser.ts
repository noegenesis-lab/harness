import { StringDecoder } from 'node:string_decoder'

/**
 * Strict LF-only JSONL stream splitter (`\n`, stripping optional preceding `\r`).
 * Intentionally avoids Node's `readline`, which also splits on Unicode line/paragraph
 * separators (U+2028 / U+2029) that are valid inside JSON string literals.
 */
export class LfLineSplitter {
  private readonly decoder = new StringDecoder('utf8')
  private buffer = ''

  constructor(private readonly onLine: (line: string) => void) {}

  push(chunk: Buffer | string): void {
    const text = typeof chunk === 'string' ? chunk : this.decoder.write(chunk)
    if (text.length === 0) return
    this.buffer += text

    let idx = this.buffer.indexOf('\n')
    while (idx !== -1) {
      let line = this.buffer.slice(0, idx)
      this.buffer = this.buffer.slice(idx + 1)
      if (line.endsWith('\r')) {
        line = line.slice(0, -1)
      }
      if (line.length > 0) {
        this.onLine(line)
      }
      idx = this.buffer.indexOf('\n')
    }
  }

  flush(): void {
    const tail = this.decoder.end()
    if (tail.length > 0) {
      this.buffer += tail
    }
    let line = this.buffer
    this.buffer = ''
    if (line.endsWith('\r')) {
      line = line.slice(0, -1)
    }
    if (line.length > 0) {
      this.onLine(line)
    }
  }
}
