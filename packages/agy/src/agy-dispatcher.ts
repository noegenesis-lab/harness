import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import type { DispatchMetadata, RuleTarget, SessionDispatcher } from '@noegenesis/harness-core'
import type { QueuedWakeup, WakeupQueue } from './wakeup-queue.js'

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

export interface ResolvedAgentApiCommand {
  readonly command: string
  readonly baseArgs: readonly string[]
}

export interface AgySessionDispatcherOptions {
  readonly wakeupQueue?: WakeupQueue
  /**
   * Override whether `agentapi` is considered directly reachable (defaults to
   * `Boolean(process.env.ANTIGRAVITY_LS_ADDRESS)` when using the default `CliAgentApiClient`).
   */
  readonly hasAgentApiEnv?: () => boolean
}

const DEFAULT_AGENTAPI_TIMEOUT_MS = 30_000
const MAX_PENDING_INJECTIONS_PER_CONVERSATION = 100

function isMainAgyBinary(binPath: string): boolean {
  const base = basename(binPath)
    .toLowerCase()
    .replace(/\.exe$/, '')
  return base === 'agy' || base === 'antigravity'
}

/**
 * Resolve the `agentapi` executable path with automatic discovery across standard Antigravity
 * installation directories so MCP servers / daemons whose `PATH` omits `antigravity-cli/bin`
 * or `antigravity/bin` still find the binary cleanly.
 */
export function resolveAgentApiBin(
  explicitBin?: string,
  env: NodeJS.ProcessEnv = process.env,
  fileExists: (path: string) => boolean = existsSync,
): string {
  const fromArg = explicitBin?.trim()
  if (fromArg) return fromArg

  const fromEnv = env.AGENTAPI_BIN?.trim()
  if (fromEnv) return fromEnv

  const fromAgyExe = env.ANTIGRAVITY_AGENTAPI_EXE?.trim()
  if (fromAgyExe) return fromAgyExe

  const exeName = process.platform === 'win32' ? 'agentapi.exe' : 'agentapi'
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir()
  const candidates: string[] = []
  const appDataDir = env.ANTIGRAVITY_APP_DATA_DIR?.trim()
  if (appDataDir) {
    candidates.push(join(appDataDir, 'bin', exeName))
  }
  candidates.push(
    join(home, '.gemini', 'antigravity', 'bin', exeName),
    join(home, '.gemini', 'antigravity-cli', 'bin', exeName),
    join(home, '.gemini', 'antigravity-ide', 'bin', exeName),
  )

  for (const candidate of candidates) {
    if (fileExists(candidate)) {
      return candidate
    }
  }

  return 'agentapi'
}

/**
 * Resolve the executable and base arguments for invoking Antigravity's `agentapi`.
 * On `agy` CLI (>= 1.5), `ANTIGRAVITY_AGENTAPI_EXE` points to the main `agy` binary
 * (which requires the leading `agentapi` subcommand, matching `~/.gemini/antigravity-cli/bin/agentapi`).
 */
export function resolveAgentApiCommand(
  explicitBin?: string,
  env: NodeJS.ProcessEnv = process.env,
  fileExists: (path: string) => boolean = existsSync,
): ResolvedAgentApiCommand {
  const command = resolveAgentApiBin(explicitBin, env, fileExists)
  return {
    command,
    baseArgs: isMainAgyBinary(command) ? ['agentapi'] : [],
  }
}

function formatAgentApiError(
  subcommand: 'send-message' | 'new-conversation',
  exitCode: number | null,
  stdout: string,
  stderr: string,
): string {
  const detail = stderr.trim() || stdout.trim()
  const base = `agentapi ${subcommand} failed (exit=${exitCode ?? 'null'}): ${detail}`
  if (detail.includes('ANTIGRAVITY_LS_ADDRESS')) {
    return `${base} (Idle background wakeups via agentapi require an Antigravity App Sidecar environment with ANTIGRAVITY_LS_ADDRESS; in agy CLI, arm the background waiter \`noema-agy-wait\` or use turn_end/PreInvocation hooks.)`
  }
  return base
}

function runCommandCapture(
  command: string,
  args: readonly string[],
  timeoutMs = DEFAULT_AGENTAPI_TIMEOUT_MS,
): Promise<{
  readonly exitCode: number | null
  readonly stdout: string
  readonly stderr: string
  readonly timedOut: boolean
}> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    const out: Buffer[] = []
    const err: Buffer[] = []
    let settled = false
    let timedOut = false

    const finish = (exitCode: number | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({
        exitCode,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
        timedOut,
      })
    }

    const timer = setTimeout(() => {
      if (settled) return
      timedOut = true
      child.kill('SIGTERM')
      const hardKill = setTimeout(() => {
        if (!settled) child.kill('SIGKILL')
      }, 1_500)
      hardKill.unref?.()
    }, timeoutMs)
    timer.unref?.()

    child.stdout.on('data', (c: Buffer) => out.push(c))
    child.stderr.on('data', (c: Buffer) => err.push(c))
    child.on('error', (e: Error) => {
      err.push(Buffer.from(e.message, 'utf8'))
      finish(null)
    })
    child.on('close', (code) => {
      finish(code)
    })
  })
}

/**
 * Default Antigravity Sidecar client backed by the official `agentapi` CLI
 * (`agentapi send-message <conversation_id> <prompt>` / `agentapi new-conversation <prompt>`),
 * with optional HTTP fallback to `ConversationService/CreateConversation` for new conversations.
 */
export class CliAgentApiClient implements AgentApiClient {
  private readonly agentApiCmd: ResolvedAgentApiCommand

  constructor(
    agentApiBin?: string,
    private readonly timeoutMs = DEFAULT_AGENTAPI_TIMEOUT_MS,
  ) {
    this.agentApiCmd = resolveAgentApiCommand(agentApiBin)
  }

  async sendMessage(conversationId: string, prompt: string): Promise<void> {
    const res = await runCommandCapture(
      this.agentApiCmd.command,
      [...this.agentApiCmd.baseArgs, 'send-message', conversationId, prompt],
      this.timeoutMs,
    )
    if (res.timedOut) {
      throw new Error(`agentapi send-message timed out after ${this.timeoutMs}ms`)
    }
    if (res.exitCode !== 0) {
      throw new Error(formatAgentApiError('send-message', res.exitCode, res.stdout, res.stderr))
    }
  }

  async newConversation(prompt: string): Promise<{ readonly conversationId: string }> {
    const res = await runCommandCapture(
      this.agentApiCmd.command,
      [...this.agentApiCmd.baseArgs, 'new-conversation', prompt],
      this.timeoutMs,
    )
    if (!res.timedOut && res.exitCode === 0) {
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
          signal: AbortSignal.timeout(this.timeoutMs),
        },
      )
      if (!response.ok) {
        throw new Error(`ConversationService/CreateConversation returned HTTP ${response.status}`)
      }
      const data = (await response.json()) as { conversation?: { id?: string } }
      return { conversationId: data.conversation?.id ?? `agy-new-${randomUUID().slice(0, 8)}` }
    }

    if (res.timedOut) {
      throw new Error(`agentapi new-conversation timed out after ${this.timeoutMs}ms`)
    }
    throw new Error(formatAgentApiError('new-conversation', res.exitCode, res.stdout, res.stderr))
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
 * - `followup` / `steer`:
 *   1. Inside a `Stop` Hook capture window: returns inline continuation text for `{ decision: "continue", reason }`.
 *   2. When `ANTIGRAVITY_LS_ADDRESS` (or an explicit `AgentApiClient`) is available: calls `agentapi send-message` / `new-conversation`.
 *   3. Otherwise (e.g. `agy` CLI embedded MCP daemon): enqueues atomically into the per-session
 *      `WakeupQueue` so a sandbox-safe `noema-agy-wait` background task triggers Antigravity's native
 *      reactive wakeup (or `Stop`/`PreInvocation` hooks deliver it if no waiter is armed).
 */
export class AgySessionDispatcher implements SessionDispatcher {
  private readonly pendingInjections = new Map<string, PendingInjection[]>()
  private readonly stopCaptures = new Map<string, string[]>()
  private readonly agentApi: AgentApiClient
  private readonly hasExplicitAgentApi: boolean
  private readonly wakeupQueue: WakeupQueue | undefined
  private readonly hasAgentApiEnv: () => boolean

  constructor(agentApi?: AgentApiClient, options: AgySessionDispatcherOptions = {}) {
    this.hasExplicitAgentApi = agentApi !== undefined
    this.agentApi = agentApi ?? new CliAgentApiClient()
    this.wakeupQueue = options.wakeupQueue
    this.hasAgentApiEnv =
      options.hasAgentApiEnv ?? (() => Boolean(process.env.ANTIGRAVITY_LS_ADDRESS))
  }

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
    if (list.length > MAX_PENDING_INJECTIONS_PER_CONVERSATION) {
      list.splice(0, list.length - MAX_PENDING_INJECTIONS_PER_CONVERSATION)
    }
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
   * Claim queued wakeups for a conversation ONLY when no live `noema-agy-wait` background task
   * is actively watching the queue, preventing contention while ensuring wakeups are never lost.
   */
  async claimQueuedWakeupsIfNoWaiter(conversationId: string): Promise<QueuedWakeup[]> {
    if (this.wakeupQueue === undefined) return []
    if (await this.wakeupQueue.hasActiveWaiter(conversationId)) {
      return []
    }
    return this.wakeupQueue.claimAll(conversationId)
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
    mode: 'followup' | 'steer',
    text: string,
    meta: DispatchMetadata,
  ): Promise<{ readonly sessionId: string }> {
    if (target.kind === 'new') {
      const created = await this.agentApi.newConversation(text)
      return { sessionId: created.conversationId }
    }

    // Merge any undrained non-waking `inject` items queued while idle so they are delivered together.
    const pending = this.drainPendingInjections(target.sessionId)
    const combinedText =
      pending.length === 0
        ? text
        : `${text}\n\n### Queued Non-Waking Context\n\n${pending.map((p) => p.text).join('\n\n')}`

    const capture = this.stopCaptures.get(target.sessionId)
    if (capture !== undefined) {
      capture.push(combinedText)
      return { sessionId: target.sessionId }
    }

    const canCallAgentApi = this.hasExplicitAgentApi || this.hasAgentApiEnv()
    if (!canCallAgentApi && this.wakeupQueue !== undefined) {
      await this.wakeupQueue.enqueue({
        sessionId: target.sessionId,
        mode,
        text: combinedText,
        meta,
      })
      return { sessionId: target.sessionId }
    }

    try {
      await this.agentApi.sendMessage(target.sessionId, combinedText)
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error)
      if (
        !this.hasExplicitAgentApi &&
        this.wakeupQueue !== undefined &&
        msg.includes('ANTIGRAVITY_LS_ADDRESS')
      ) {
        await this.wakeupQueue.enqueue({
          sessionId: target.sessionId,
          mode,
          text: combinedText,
          meta,
        })
        return { sessionId: target.sessionId }
      }
      // Restore drained injections if sendMessage failed so context is not lost.
      if (pending.length > 0) {
        const existing = this.pendingInjections.get(target.sessionId) ?? []
        this.pendingInjections.set(target.sessionId, [...pending, ...existing])
      }
      throw error
    }
    return { sessionId: target.sessionId }
  }
}
