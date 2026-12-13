import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import type {
  DispatchMetadata,
  RuleTarget,
  SessionDispatcher,
  WakeupRepository,
} from '@noegenesis/harness-core'

const execute = promisify(execFile)
const MAX_PENDING_INJECTIONS_PER_THREAD = 100
const DEFAULT_QUEUE_TIMEOUT_MS = 30_000
const DEFAULT_QUEUE_MAX_BUFFER_BYTES = 1024 * 1024

export interface QueueCodexMessageOptions {
  readonly codexBin?: string
  readonly timeoutMs?: number
}

export async function queueCodexMessage(
  threadId: string,
  text: string,
  options: QueueCodexMessageOptions = {},
): Promise<void> {
  const bin = options.codexBin?.trim() || process.env.CODEX_BIN?.trim() || 'codex'
  const { stderr } = await execute(
    bin,
    ['queue', '--thread', threadId, '--message', text, '--resume'],
    {
      timeout: options.timeoutMs ?? DEFAULT_QUEUE_TIMEOUT_MS,
      maxBuffer: DEFAULT_QUEUE_MAX_BUFFER_BYTES,
    },
  )
  // `codex queue --resume` can enqueue the message while warning that resume failed;
  // do not retry or the queued message would be duplicated.
  if (stderr.trim()) {
    process.stderr.write(stderr)
  }
}

export type CodexEnqueueFn = (threadId: string, text: string) => Promise<void>

export interface CodexHookOutput {
  readonly decision?: 'block'
  readonly reason?: string
  readonly hookSpecificOutput?: {
    readonly hookEventName: 'UserPromptSubmit'
    readonly additionalContext: string
  }
}

function injectScopeKey(threadId: string): string {
  return `codex:inject:${threadId}`
}

export class CodexSessionDispatcher implements SessionDispatcher {
  private readonly continuations = new Map<string, string[]>()
  private readonly draining = new Set<string>()
  private readonly enqueue: CodexEnqueueFn

  constructor(
    private readonly repository: WakeupRepository,
    enqueue?: CodexEnqueueFn,
    options: QueueCodexMessageOptions = {},
  ) {
    this.enqueue = enqueue ?? ((threadId, text) => queueCodexMessage(threadId, text, options))
  }

  async inject(
    target: RuleTarget,
    text: string,
    meta: DispatchMetadata,
  ): Promise<{ readonly delivered: boolean; readonly sessionId?: string }> {
    if (target.kind !== 'session') return { delivered: false }
    const scopeKey = injectScopeKey(target.sessionId)
    await this.repository.putStagedContext({
      id: randomUUID(),
      scopeKey,
      content: text,
      ruleId: meta.ruleId,
      ruleName: meta.ruleName,
      createdAt: new Date().toISOString(),
    })
    const existing = this.repository.listStagedContexts(scopeKey)
    if (existing.length > MAX_PENDING_INJECTIONS_PER_THREAD) {
      const overflow = existing.slice(0, existing.length - MAX_PENDING_INJECTIONS_PER_THREAD)
      await this.repository.deleteStagedContexts(overflow.map((item) => item.id))
    }
    return { delivered: true, sessionId: target.sessionId }
  }

  async drainInjections(threadId: string): Promise<CodexHookOutput> {
    const items = await this.claimPendingInjections(threadId)
    if (items.length === 0) return {}
    return {
      hookSpecificOutput: {
        hookEventName: 'UserPromptSubmit',
        additionalContext: items.map((item) => item.content).join('\n\n'),
      },
    }
  }

  async wakeup(
    target: RuleTarget,
    _mode: 'followup' | 'steer',
    text: string,
    _meta: DispatchMetadata,
  ): Promise<{ readonly sessionId: string }> {
    if (target.kind !== 'session') {
      throw new Error('Codex requires an existing thread; target.kind="new" is not supported')
    }
    const { sessionId } = target
    const pending = await this.claimPendingInjections(sessionId)
    const combinedText =
      pending.length === 0
        ? text
        : `${text}\n\n### Queued Non-Waking Context\n\n${pending.map((item) => item.content).join('\n\n')}`

    const messages = this.continuations.get(sessionId)
    if (messages !== undefined) {
      messages.push(combinedText)
      return { sessionId }
    }

    try {
      await this.enqueue(sessionId, combinedText)
    } catch (error: unknown) {
      // Restore claimed injections so context is never lost if queueing fails.
      for (const item of pending) {
        await this.repository.putStagedContext(item).catch(() => {})
      }
      throw error
    }
    return { sessionId }
  }

  async onStop(threadId: string, evaluate: () => Promise<void>): Promise<CodexHookOutput> {
    if (this.continuations.has(threadId)) return {}
    const messages: string[] = []
    this.continuations.set(threadId, messages)
    try {
      await evaluate()
      return messages.length > 0 ? { decision: 'block', reason: messages.join('\n\n---\n\n') } : {}
    } finally {
      this.continuations.delete(threadId)
    }
  }

  /**
   * Out-of-band fallback used when a `Stop` hook client disconnects before receiving
   * an inline continuation response so the wakeup is never silently dropped.
   */
  async enqueueFallback(threadId: string, text: string): Promise<void> {
    await this.enqueue(threadId, text)
  }

  private async claimPendingInjections(threadId: string) {
    const scopeKey = injectScopeKey(threadId)
    const items = this.repository.listStagedContexts(scopeKey)
    if (items.length === 0 || this.draining.has(threadId)) return []
    this.draining.add(threadId)
    try {
      await this.repository.deleteStagedContexts(items.map((item) => item.id))
      return items
    } finally {
      this.draining.delete(threadId)
    }
  }
}
