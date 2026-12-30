import { randomUUID } from 'node:crypto'
import { LfLineSplitter } from '../../stdio/jsonl-stream-parser.js'

interface DshModelSelection {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

interface DshSessionEvent {
  readonly seq: number
  readonly type: string
  readonly data?: Record<string, unknown>
}

interface DshRpcAgent {
  readonly id: string
  readonly session: {
    readonly id: string
    readonly seq: number
    readonly events: readonly DshSessionEvent[]
  }
  followup(message: unknown): void
  steer(message: unknown): void
  cancel(cause: string, options?: { readonly keepInbox?: boolean }): void
  whenIdle(): Promise<void>
}

interface DshAgentHandle {
  readonly agent: DshRpcAgent
  dispose(): Promise<void>
}

interface DshAgentContext {
  on(event: string, listener: (...args: unknown[]) => unknown): () => void
}

interface DshRpcHostContext {
  get(key: string): unknown
}

export interface DshRpcIo {
  readonly stdin: NodeJS.ReadableStream
  readonly stdout: { write(chunk: string): unknown }
  readonly stderr: { write(chunk: string): unknown }
  readonly env: NodeJS.ProcessEnv
  readonly cwd: () => string
  readonly exit: (code: number) => void
}

/** Stable Cordis plugin name for the DSH stdio RPC overlay. */
export const name = 'noema-dsh-rpc'

/** Core DSH services required by the stdio JSONL RPC runner. */
export const inject = ['agentDefaultModel', 'agents', 'sessions'] as const

function installInlineModelSelection(
  agentCtx: DshAgentContext,
  selection: DshModelSelection,
): () => void {
  const ref: { current: DshModelSelection; assembled: DshModelSelection | undefined } = {
    current: selection,
    assembled: undefined,
  }
  const disposeAssembly = agentCtx.on('system-prompt/assemble', async (...args: unknown[]) => {
    const next = args[2] as () => Promise<Record<string, unknown>>
    const selected = ref.current
    const assembled = await next()
    ref.assembled = selected
    const prevVars =
      typeof assembled.variables === 'object' && assembled.variables !== null
        ? (assembled.variables as Record<string, unknown>)
        : {}
    return {
      ...assembled,
      variables: {
        ...prevVars,
        provider: selected.provider,
        model: selected.model,
      },
    }
  })
  const disposeRequest = agentCtx.on('agent/request', async (...args: unknown[]) => {
    const next = args[1] as () => Promise<Record<string, unknown>>
    const resolved = await next()
    const selected = ref.assembled
    if (selected === undefined) return resolved
    const { reasoningEffort: _drop, ...withoutEffort } = resolved
    return {
      ...withoutEffort,
      provider: selected.provider,
      model: selected.model,
      ...(selected.reasoningEffort === undefined
        ? {}
        : { reasoningEffort: selected.reasoningEffort }),
    }
  })
  return () => {
    disposeAssembly()
    disposeRequest()
  }
}

function createUserMessage(text: string): Record<string, unknown> {
  return Object.freeze({
    id: randomUUID(),
    role: 'user',
    content: Object.freeze([Object.freeze({ type: 'text', text })]),
    source: Object.freeze({ kind: 'user' }),
  })
}

function resolveModelSelection(base: DshModelSelection, override?: string): DshModelSelection {
  const trimmed = override?.trim()
  if (!trimmed) return base
  const slashIdx = trimmed.indexOf('/')
  if (slashIdx > 0 && slashIdx < trimmed.length - 1) {
    return {
      ...base,
      provider: trimmed.slice(0, slashIdx),
      model: trimmed.slice(slashIdx + 1),
    }
  }
  return { ...base, model: trimmed }
}

function summarizeEvents(
  events: readonly DshSessionEvent[],
  firstSeq: number,
): {
  readonly text: string
  readonly reason?: Record<string, unknown>
  readonly usage?: Record<string, unknown>
  readonly toolCallCount?: number
  readonly model?: string
} {
  let started = false
  let text = ''
  let reason: Record<string, unknown> | undefined
  let usage: Record<string, unknown> | undefined
  let model: string | undefined
  let toolCallCount = 0

  for (const event of events) {
    if (event.seq < firstSeq) continue
    if (event.type === 'turn/start') {
      started = true
      continue
    }
    if (!started) continue
    if (event.type === 'tool/call' || event.type === 'tool/start' || event.type === 'tool_call') {
      toolCallCount += 1
    }
    if (event.type === 'assistant/message') {
      const message = event.data?.message as
        | {
            content?: Array<{ type?: string; text?: string }>
            usage?: Record<string, unknown>
            model?: string
          }
        | undefined
      const joined = (message?.content ?? [])
        .filter((b) => b.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text ?? '')
        .join('')
      if (joined.length > 0) text = joined
      if (typeof message?.model === 'string' && message.model.trim().length > 0) {
        model = message.model
      }
      if (typeof message?.usage === 'object' && message.usage !== null) {
        usage = message.usage
      }
    }
    if (event.type === 'turn/end') {
      const r = event.data?.reason
      if (typeof r === 'object' && r !== null) {
        reason = r as Record<string, unknown>
      }
      const endUsage = event.data?.usage
      if (typeof endUsage === 'object' && endUsage !== null) {
        usage = endUsage as Record<string, unknown>
      }
      if (typeof event.data?.model === 'string' && event.data.model.trim().length > 0) {
        model = event.data.model
      }
    }
  }
  return {
    text,
    ...(reason === undefined ? {} : { reason }),
    ...(usage === undefined ? {} : { usage }),
    ...(toolCallCount > 0 ? { toolCallCount } : {}),
    ...(model === undefined ? {} : { model }),
  }
}

function formatTurnOutcome(outcome: {
  readonly text: string
  readonly reason?: Record<string, unknown>
}): { readonly ok: boolean; readonly aborted: boolean; readonly error?: string } {
  const kind = typeof outcome.reason?.kind === 'string' ? outcome.reason.kind : 'completed'
  if (kind === 'completed') {
    return { ok: true, aborted: false }
  }
  if (kind === 'cancelled' || kind === 'aborted' || kind === 'interrupted') {
    return { ok: false, aborted: true, error: `Turn ${kind}` }
  }
  const errObj = outcome.reason?.error as { code?: unknown; message?: unknown } | undefined
  const detail =
    errObj !== undefined
      ? `${String(errObj.code ?? 'error')}: ${String(errObj.message ?? 'unknown error')}`
      : `Turn ended with reason "${kind}"`
  return { ok: false, aborted: false, error: detail }
}

/**
 * Starts the long-lived DSH stdio JSONL RPC loop over `ctx.agents`.
 * Exported separately so unit tests can drive it directly with mock Cordis services.
 */
export async function runDshRpcServer(ctx: DshRpcHostContext, io: DshRpcIo): Promise<void> {
  const loader = ctx.get('loader') as { await?: () => Promise<void> } | undefined
  await loader?.await?.()

  const agents = ctx.get('agents') as
    | {
        create(options: Record<string, unknown>): Promise<DshAgentHandle>
        resume?(options: Record<string, unknown>): Promise<DshAgentHandle>
      }
    | undefined
  const defaultModel = ctx.get('agentDefaultModel') as
    | { currentSelection(): DshModelSelection }
    | undefined
  const sessions = ctx.get('sessions') as { flush(session: unknown): Promise<void> } | undefined

  if (agents === undefined || defaultModel === undefined || sessions === undefined) {
    throw new Error('noema-dsh-rpc requires agents, agentDefaultModel, and sessions services')
  }

  const baseSelection = defaultModel.currentSelection()
  const selection = resolveModelSelection(baseSelection, io.env.NOEMA_DSH_RPC_MODEL)
  const cwd = io.env.NOEMA_DSH_RPC_CWD?.trim() || io.cwd()
  const resumeSessionId = io.env.NOEMA_DSH_RPC_RESUME_SESSION_ID?.trim()

  const setup = (agentCtx: DshAgentContext) => {
    installInlineModelSelection(agentCtx, selection)
  }

  let handle: DshAgentHandle
  if (resumeSessionId && typeof agents.resume === 'function') {
    handle = await agents.resume({
      sessionId: resumeSessionId,
      setup,
    })
  } else {
    handle = await agents.create({
      sessionId: `session-${randomUUID()}`,
      meta: { cwd },
      agentOptions: {
        provider: selection.provider,
        model: selection.model,
      },
      setup,
    })
  }

  const { agent } = handle
  await agent.whenIdle()

  const writeRecord = (record: Record<string, unknown>) => {
    io.stdout.write(`${JSON.stringify(record)}\n`)
  }

  let isRunning = false
  let closed = false
  let activeMonitor: Promise<void> | undefined

  const startTurnMonitor = (firstSeq: number) => {
    if (activeMonitor !== undefined) return
    isRunning = true
    activeMonitor = (async () => {
      try {
        const startedAt = Date.now()
        await agent.whenIdle()
        await sessions.flush(agent.session).catch(() => {})
        const summarized = summarizeEvents(agent.session.events, firstSeq)
        const formatted = formatTurnOutcome(summarized)
        isRunning = false
        if (!closed) {
          const metrics: Record<string, unknown> = {
            durationMs: Math.max(0, Date.now() - startedAt),
            ...(summarized.toolCallCount === undefined
              ? {}
              : { toolCallCount: summarized.toolCallCount }),
            ...(summarized.model === undefined ? {} : { model: summarized.model }),
            ...(summarized.usage ?? {}),
          }
          writeRecord({
            type: 'turn_settled',
            sessionId: agent.session.id,
            ok: formatted.ok,
            aborted: formatted.aborted,
            text: summarized.text,
            metrics,
            ...(formatted.error === undefined ? {} : { error: formatted.error }),
          })
        }
      } catch (error: unknown) {
        isRunning = false
        if (!closed) {
          writeRecord({
            type: 'turn_settled',
            sessionId: agent.session.id,
            ok: false,
            aborted: false,
            text: '',
            error: error instanceof Error ? error.message : String(error),
          })
        }
      } finally {
        activeMonitor = undefined
      }
    })()
  }

  const shutdown = async (code: number) => {
    if (closed) return
    closed = true
    try {
      await sessions.flush(agent.session).catch(() => {})
      await handle.dispose().catch(() => {})
    } finally {
      io.exit(code)
    }
  }

  const handleCommand = async (rawLine: string) => {
    let cmd: Record<string, unknown>
    try {
      const parsed = JSON.parse(rawLine)
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return
      cmd = parsed as Record<string, unknown>
    } catch {
      return
    }

    const id = typeof cmd.id === 'string' ? cmd.id : undefined
    const type = typeof cmd.type === 'string' ? cmd.type : ''

    const respondOk = (command: string, data?: Record<string, unknown>) => {
      writeRecord({
        ...(id === undefined ? {} : { id }),
        type: 'response',
        command,
        success: true,
        ...(data === undefined ? {} : { data }),
      })
    }

    const respondErr = (command: string, error: string) => {
      writeRecord({
        ...(id === undefined ? {} : { id }),
        type: 'response',
        command,
        success: false,
        error,
      })
    }

    if (type === 'get_state') {
      respondOk('get_state', { sessionId: agent.session.id, isRunning })
      return
    }

    if (type === 'prompt' || type === 'followup' || type === 'steer') {
      const messageText = typeof cmd.message === 'string' ? cmd.message : ''
      if (messageText.trim().length === 0) {
        respondErr(type, 'message must be a non-empty string')
        return
      }
      const firstSeq = agent.session.seq
      const msg = createUserMessage(messageText)
      const wasRunning = isRunning
      if (type === 'steer') {
        agent.steer(msg)
      } else {
        agent.followup(msg)
      }
      startTurnMonitor(firstSeq)
      respondOk(type, { disposition: wasRunning ? 'queued' : 'started' })
      return
    }

    if (type === 'abort') {
      agent.cancel('Aborted by parent harness', { keepInbox: false })
      await agent.whenIdle().catch(() => {})
      respondOk('abort')
      return
    }

    if (type === 'close') {
      respondOk('close')
      await shutdown(0)
      return
    }

    respondErr(type || 'unknown', `Unsupported DSH RPC command "${type}"`)
  }

  const splitter = new LfLineSplitter((line) => {
    void handleCommand(line)
  })

  io.stdin.on('data', (chunk: Buffer | string) => {
    splitter.push(chunk)
  })
  io.stdin.on('end', () => {
    splitter.flush()
    void shutdown(0)
  })

  writeRecord({ type: 'ready', sessionId: agent.session.id })
}

/**
 * Cordis plugin entry point loaded by `dsh --profile headless --patch <overlay.yml>`.
 */
export function apply(ctx: DshRpcHostContext): void {
  const exit = ctx.get('appExit') as ((code: number) => void) | undefined
  if (typeof exit !== 'function') {
    throw new Error('noema-dsh-rpc: launcher must provide ctx.appExit')
  }
  const io: DshRpcIo = {
    stdin: process.stdin,
    stdout: process.stdout,
    stderr: process.stderr,
    env: process.env,
    cwd: () => process.cwd(),
    exit,
  }
  runDshRpcServer(ctx, io).catch((error: unknown) => {
    io.stderr.write(`noema-dsh-rpc: ${error instanceof Error ? error.message : String(error)}\n`)
    exit(1)
  })
}
