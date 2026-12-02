import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import type { DispatchMetadata, RuleTarget, SessionDispatcher } from '@noegenesis/harness-core'

export interface PendingInjection {
  readonly id: string
  readonly conversationId: string
  readonly text: string
  readonly meta: DispatchMetadata
  readonly createdAt: string
}

export interface AgentApiClient {
  sendMessage(conversationId: string, prompt: string): Promise<void>
  newConversation(prompt: string): Promise<{ readonly conversationId: string }>
}

function runCommandCapture(
  command: string,
  args: readonly string[],
): Promise<{ readonly exitCode: number | null; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    const out: Buffer[] = []
    const err: Buffer[] = []
    child.stdout.on('data', (c: Buffer) => out.push(c))
    child.stderr.on('data', (c: Buffer) => err.push(c))
    child.on('error', (e: Error) => {
      err.push(Buffer.from(e.message, 'utf8'))
      resolve({ exitCode: null, stdout: '', stderr: Buffer.concat(err).toString('utf8') })
    })
    child.on('close', (code) => {
      resolve({
        exitCode: code,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
      })
    })
  })
}

/**
 * Default Antigravity Sidecar client backed by the official `agentapi` CLI
 * (`agentapi send-message <conversation_id> <prompt>` / `agentapi new-conversation <prompt>`),
 * with optional HTTP fallback to `ConversationService/CreateConversation` for new conversations.
 */
export class CliAgentApiClient implements AgentApiClient {
  constructor(private readonly agentApiBin = process.env.AGENTAPI_BIN ?? 'agentapi') {}

  async sendMessage(conversationId: string, prompt: string): Promise<void> {
    const res = await runCommandCapture(this.agentApiBin, ['send-message', conversationId, prompt])
    if (res.exitCode !== 0) {
      throw new Error(
        `agentapi send-message failed (exit=${res.exitCode ?? 'null'}): ${res.stderr.trim() || res.stdout.trim()}`,
      )
    }
  }

  async newConversation(prompt: string): Promise<{ readonly conversationId: string }> {
    const res = await runCommandCapture(this.agentApiBin, ['new-conversation', prompt])
    if (res.exitCode === 0) {
      const text = res.stdout.trim()
      const parsedId = extractConversationId(text)
      return { conversationId: parsedId ?? `agy-new-${randomUUID().slice(0, 8)}` }
    }

    // Fallback to official ConversationService HTTP endpoint when running inside Antigravity shell env
    const lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS
    const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN
    if (lsAddress && csrfToken) {
      const body: Record<string, unknown> = {
        prompt: [{ text: prompt }],
      }
      if (process.env.ANTIGRAVITY_PROJECT_ID) {
        body.projectId = process.env.ANTIGRAVITY_PROJECT_ID
      }
      const response = await fetch(
        `http://${lsAddress}/product.v1.ConversationService/CreateConversation`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Connect-Protocol-Version': '1',
            'x-antigravity-csrf-token': csrfToken,
          },
          body: JSON.stringify(body),
        },
      )
      if (!response.ok) {
        throw new Error(`ConversationService/CreateConversation returned HTTP ${response.status}`)
      }
      const data = (await response.json()) as { conversation?: { id?: string } }
      return { conversationId: data.conversation?.id ?? `agy-new-${randomUUID().slice(0, 8)}` }
    }

    throw new Error(
      `agentapi new-conversation failed (exit=${res.exitCode ?? 'null'}): ${res.stderr.trim() || res.stdout.trim()}`,
    )
  }
}

function extractConversationId(output: string): string | undefined {
  if (output.length === 0) return undefined
  try {
    const json = JSON.parse(output) as Record<string, unknown>
    if (typeof json.conversationId === 'string') return json.conversationId
    if (typeof json.id === 'string') return json.id
    if (typeof json.conversation === 'object' && json.conversation !== null) {
      const conv = json.conversation as Record<string, unknown>
      if (typeof conv.id === 'string') return conv.id
    }
  } catch {
    const firstLine = output.split(/\r?\n/)[0]?.trim()
    if (firstLine && !firstLine.includes(' ')) return firstLine
  }
  return undefined
}

/**
 * Antigravity SessionDispatcher:
 * - `inject` queues non-waking context to be injected by the `PreInvocation` Hook.
 * - `followup` / `steer` triggers `agentapi send-message` / `new-conversation`, OR
 *   when invoked inside a `Stop` Hook capture window, returns inline continuation text
 *   for `{ decision: "continue", reason }`.
 */
export class AgySessionDispatcher implements SessionDispatcher {
  private readonly pendingInjections = new Map<string, PendingInjection[]>()
  private readonly stopCaptures = new Map<string, string[]>()

  constructor(private readonly agentApi: AgentApiClient = new CliAgentApiClient()) {}

  async inject(
    target: RuleTarget,
    text: string,
    meta: DispatchMetadata,
  ): Promise<{ readonly delivered: boolean; readonly sessionId?: string }> {
    if (target.kind !== 'session') {
      return { delivered: false }
    }
    const list = this.pendingInjections.get(target.sessionId) ?? []
    list.push({
      id: randomUUID(),
      conversationId: target.sessionId,
      text,
      meta,
      createdAt: new Date().toISOString(),
    })
    this.pendingInjections.set(target.sessionId, list)
    return { delivered: true, sessionId: target.sessionId }
  }

  /**
   * Drain queued non-waking injections for a conversation (called by the `PreInvocation` Hook).
   */
  drainPendingInjections(conversationId: string): PendingInjection[] {
    const list = this.pendingInjections.get(conversationId)
    if (list === undefined || list.length === 0) return []
    this.pendingInjections.delete(conversationId)
    return list
  }

  /**
   * Capture synchronous `turn_end` wakeups triggered during a `Stop` Hook so they can be
   * returned inline via `{ decision: "continue", reason }` instead of racing with `agentapi`.
   */
  async captureStopContinuations(
    conversationId: string,
    run: () => Promise<void>,
  ): Promise<string[]> {
    const captured: string[] = []
    this.stopCaptures.set(conversationId, captured)
    try {
      await run()
      return captured
    } finally {
      this.stopCaptures.delete(conversationId)
    }
  }

  async wakeup(
    target: RuleTarget,
    _mode: 'followup' | 'steer',
    text: string,
    _meta: DispatchMetadata,
  ): Promise<{ readonly sessionId: string }> {
    if (target.kind === 'new') {
      const created = await this.agentApi.newConversation(text)
      return { sessionId: created.conversationId }
    }

    const capture = this.stopCaptures.get(target.sessionId)
    if (capture !== undefined) {
      capture.push(text)
      return { sessionId: target.sessionId }
    }

    await this.agentApi.sendMessage(target.sessionId, text)
    return { sessionId: target.sessionId }
  }
}
