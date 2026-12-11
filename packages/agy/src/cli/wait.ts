#!/usr/bin/env node
import { resolveAgyPaths } from '../paths.js'
import { FileWakeupQueue } from '../wakeup-queue.js'

interface ParsedWaitArgs {
  readonly sessionId?: string
  readonly timeoutMs?: number
  readonly queueDir?: string
  readonly json: boolean
  readonly help: boolean
}

function parseArgs(argv: readonly string[]): ParsedWaitArgs {
  let sessionId: string | undefined
  let timeoutMs: number | undefined
  let queueDir: string | undefined
  let json = false
  let help = false

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') {
      help = true
    } else if (arg === '--json') {
      json = true
    } else if (arg === '--session' && argv[i + 1] !== undefined) {
      sessionId = argv[i + 1]
      i += 1
    } else if (arg?.startsWith('--session=')) {
      sessionId = arg.slice('--session='.length)
    } else if (arg === '--timeout' && argv[i + 1] !== undefined) {
      timeoutMs = Number.parseInt(argv[i + 1] ?? '', 10)
      i += 1
    } else if (arg?.startsWith('--timeout=')) {
      timeoutMs = Number.parseInt(arg.slice('--timeout='.length), 10)
    } else if (arg === '--queue-dir' && argv[i + 1] !== undefined) {
      queueDir = argv[i + 1]
      i += 1
    } else if (arg?.startsWith('--queue-dir=')) {
      queueDir = arg.slice('--queue-dir='.length)
    }
  }

  return {
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? { timeoutMs }
      : {}),
    ...(queueDir === undefined ? {} : { queueDir }),
    json,
    help,
  }
}

const parsed = parseArgs(process.argv.slice(2))

if (parsed.help) {
  process.stdout.write(
    `${[
      'Usage: noema-agy-wait [--session <conversation_id>] [--timeout <ms>] [--queue-dir <path>] [--json]',
      '',
      'Blocks until a noema-harness wakeup (delegation notification, timer, or stream rule)',
      'arrives for the target Antigravity conversation, prints the wakeup payload, and exits 0',
      'so Antigravity triggers native reactive wakeup for the idle conversation.',
      '',
      'Defaults --session to $ANTIGRAVITY_CONVERSATION_ID.',
    ].join('\n')}\n`,
  )
  process.exit(0)
}

const sessionId = parsed.sessionId?.trim() || process.env.ANTIGRAVITY_CONVERSATION_ID?.trim()
if (!sessionId) {
  process.stderr.write(
    '[noema-harness] noema-agy-wait requires --session <conversation_id> or ANTIGRAVITY_CONVERSATION_ID\n',
  )
  process.exit(1)
}

const paths = resolveAgyPaths(
  parsed.queueDir === undefined ? undefined : { wakeupQueueDir: parsed.queueDir },
)
const queue = new FileWakeupQueue(paths.wakeupQueueDir)
const controller = new AbortController()

const onSignal = () => {
  controller.abort()
}
process.on('SIGINT', onSignal)
process.on('SIGTERM', onSignal)

try {
  const items = await queue.waitForWakeups(sessionId, {
    ...(parsed.timeoutMs === undefined ? {} : { timeoutMs: parsed.timeoutMs }),
    signal: controller.signal,
  })
  if (parsed.json) {
    process.stdout.write(`${JSON.stringify(items, null, 2)}\n`)
  } else if (items.length > 0) {
    process.stdout.write(`${items.map((item) => item.text).join('\n\n---\n\n')}\n`)
  }
} catch (error: unknown) {
  process.stderr.write(
    `[noema-harness] noema-agy-wait failed: ${error instanceof Error ? error.message : String(error)}\n`,
  )
  process.exit(1)
}
