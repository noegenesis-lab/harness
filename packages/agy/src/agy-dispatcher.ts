import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, isAbsolute, join } from 'node:path'
import type { DispatchMetadata, RuleTarget, SessionDispatcher } from '@noegenesis/harness-core'

export interface PendingInjection {
  readonly id: string
  readonly conversationId: string
  readonly text: string
  readonly meta: DispatchMetadata
  readonly createdAt: string
  readonly degradedFallback?: boolean
}

export interface AgySessionCredentials {
  readonly lsAddress?: string
  readonly csrfToken?: string
  readonly agentApiExe?: string
  readonly projectId?: string
  readonly appDataDir?: string
}

export interface AgentApiClient {
  sendMessage(conversationId: string, prompt: string): Promise<void>
  newConversation(prompt: string): Promise<{ readonly conversationId: string }>
}

export interface CliAgentApiClientOptions {
  readonly timeoutMs?: number
  readonly env?: NodeJS.ProcessEnv
  readonly credentialsProvider?: (conversationId?: string) => AgySessionCredentials | undefined
}

const DEFAULT_AGENTAPI_TIMEOUT_MS = 30_000
const MAX_PENDING_INJECTIONS_PER_CONVERSATION = 100
const MAX_SESSION_CREDENTIALS = 256
const MAX_AGENTAPI_CAPTURE_BYTES = 64 * 1024
const MAX_AGENTAPI_ERROR_DETAIL_CHARS = 512

const CONTROL_CHAR_RE = /[\r\n\0]/
const LOOPBACK_HOST_PORT_RE = /^(?:127\.0\.0\.1|localhost|\[::1\]):(\d{1,5})$/

class AgentApiTimeoutError extends Error {
  readonly timedOut = true
  constructor(message: string) {
    super(message)
    this.name = 'AgentApiTimeoutError'
  }
}

function normalizeCredentialField(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed.length === 0 || CONTROL_CHAR_RE.test(trimmed)) return undefined
  return trimmed
}

function parseLoopbackLsAddress(value: unknown): string | undefined {
  const normalized = normalizeCredentialField(value)
  if (normalized === undefined) return undefined
  const match = LOOPBACK_HOST_PORT_RE.exec(normalized)
  if (match === null) return undefined
  const port = Number(match[1])
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return undefined
  return normalized
}

function parseTrustedAgentApiExe(value: unknown): string | undefined {
  const normalized = normalizeCredentialField(value)
  if (normalized === undefined || !isAbsolute(normalized)) return undefined
  const base = basename(normalized).toLowerCase()
  if (base !== 'agentapi' && base !== 'agentapi.exe' && base !== 'agy' && base !== 'agy.exe') {
    return undefined
  }
  return normalized
}

function buildAgentApiArgs(
  agentApiBin: string,
  subcommandArgs: readonly string[],
): readonly string[] {
  const base = basename(agentApiBin).toLowerCase()
  if (base === 'agy' || base === 'agy.exe') {
    return ['agentapi', ...subcommandArgs]
  }
  return subcommandArgs
}

function normalizeSessionCredentials(
  input: AgySessionCredentials | undefined,
): AgySessionCredentials | undefined {
  if (input === undefined || input === null || typeof input !== 'object') return undefined
  const lsAddress = parseLoopbackLsAddress(input.lsAddress)
  const csrfToken = normalizeCredentialField(input.csrfToken)
  const agentApiExe = parseTrustedAgentApiExe(input.agentApiExe)
  const projectId = normalizeCredentialField(input.projectId)
  const appDataDir = normalizeCredentialField(input.appDataDir)
  if (
    lsAddress === undefined &&
    csrfToken === undefined &&
    agentApiExe === undefined &&
    projectId === undefined &&
    appDataDir === undefined
  ) {
    return undefined
  }
  return {
    ...(lsAddress === undefined ? {} : { lsAddress }),
    ...(csrfToken === undefined ? {} : { csrfToken }),
    ...(agentApiExe === undefined ? {} : { agentApiExe }),
    ...(projectId === undefined ? {} : { projectId }),
    ...(appDataDir === undefined ? {} : { appDataDir }),
  }
}

function redactSecretText(raw: string, env: NodeJS.ProcessEnv): string {
  let text = raw
  const csrf = env.ANTIGRAVITY_CSRF_TOKEN?.trim()
  if (csrf) {
    text = text.split(csrf).join('[redacted-csrf-token]')
  }
  const ls = env.ANTIGRAVITY_LS_ADDRESS?.trim()
  if (ls) {
    text = text.split(ls).join('[redacted-ls-address]')
  }
  if (text.length > MAX_AGENTAPI_ERROR_DETAIL_CHARS) {
    text = `${text.slice(0, MAX_AGENTAPI_ERROR_DETAIL_CHARS)}... [truncated]`
  }
  return text
}

function missingLsAddressError(subcommand: 'send-message' | 'new-conversation'): Error {
  return new Error(
    `agentapi ${subcommand} skipped: ANTIGRAVITY_LS_ADDRESS is not set (Idle background wakeups via agentapi require an Antigravity App Sidecar environment with ANTIGRAVITY_LS_ADDRESS, or session credentials synced from Antigravity Hooks; in agy CLI without LS credentials, use turn_end rules via the Stop hook or inject via the PreInvocation hook.)`,
  )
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

function formatAgentApiError(
  subcommand: 'send-message' | 'new-conversation',
  exitCode: number | null,
  stdout: string,
  stderr: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const detail = redactSecretText(stderr.trim() || stdout.trim(), env)
  const base = `agentapi ${subcommand} failed (exit=${exitCode ?? 'null'}): ${detail}`
  if (detail.includes('ANTIGRAVITY_LS_ADDRESS')) {
    return `${base} (Idle background wakeups via agentapi require an Antigravity App Sidecar environment with ANTIGRAVITY_LS_ADDRESS; in agy CLI, use turn_end rules via the Stop hook or inject via the PreInvocation hook.)`
  }
  return base
}

function runCommandCapture(
  command: string,
  args: readonly string[],
  timeoutMs = DEFAULT_AGENTAPI_TIMEOUT_MS,
  env?: NodeJS.ProcessEnv,
): Promise<{
  readonly exitCode: number | null
  readonly stdout: string
  readonly stderr: string
  readonly timedOut: boolean
}> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(env === undefined ? {} : { env }),
    })
    const out: Buffer[] = []
    const err: Buffer[] = []
    let outBytes = 0
    let errBytes = 0
    let settled = false
    let timedOut = false

    const appendBounded = (chunks: Buffer[], currentBytes: number, chunk: Buffer): number => {
      if (currentBytes >= MAX_AGENTAPI_CAPTURE_BYTES) return currentBytes
      const remaining = MAX_AGENTAPI_CAPTURE_BYTES - currentBytes
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk
      chunks.push(slice)
      return currentBytes + slice.length
    }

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

    child.stdout.on('data', (c: Buffer) => {
      outBytes = appendBounded(out, outBytes, c)
    })
    child.stderr.on('data', (c: Buffer) => {
      errBytes = appendBounded(err, errBytes, c)
    })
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
  private readonly explicitBin: string | undefined
  private readonly timeoutMs: number
  private readonly baseEnv: NodeJS.ProcessEnv | undefined
  private readonly credentialsProvider:
    | ((conversationId?: string) => AgySessionCredentials | undefined)
    | undefined

  constructor(
    agentApiBin?: string,
    timeoutOrOptions: number | CliAgentApiClientOptions = DEFAULT_AGENTAPI_TIMEOUT_MS,
  ) {
    this.explicitBin = agentApiBin
    if (typeof timeoutOrOptions === 'number') {
      this.timeoutMs = timeoutOrOptions
    } else {
      this.timeoutMs = timeoutOrOptions.timeoutMs ?? DEFAULT_AGENTAPI_TIMEOUT_MS
      this.baseEnv = timeoutOrOptions.env
      this.credentialsProvider = timeoutOrOptions.credentialsProvider
    }
  }

  private buildEffectiveEnv(conversationId?: string): NodeJS.ProcessEnv {
    const base = this.baseEnv ?? process.env
    const creds = this.credentialsProvider?.(conversationId)
    if (creds === undefined) {
      return base
    }
    // Strip ambient ANTIGRAVITY_* credentials before applying session credentials so
    // host/App-Sidecar tokens can never bleed into a different session's invocation.
    const {
      ANTIGRAVITY_LS_ADDRESS: _ls,
      ANTIGRAVITY_CSRF_TOKEN: _csrf,
      ANTIGRAVITY_AGENTAPI_EXE: _exe,
      ANTIGRAVITY_PROJECT_ID: _proj,
      ANTIGRAVITY_APP_DATA_DIR: _appData,
      ...cleanBase
    } = base
    return {
      ...cleanBase,
      ...(creds.lsAddress ? { ANTIGRAVITY_LS_ADDRESS: creds.lsAddress } : {}),
      ...(creds.csrfToken ? { ANTIGRAVITY_CSRF_TOKEN: creds.csrfToken } : {}),
      ...(creds.agentApiExe ? { ANTIGRAVITY_AGENTAPI_EXE: creds.agentApiExe } : {}),
      ...(creds.projectId ? { ANTIGRAVITY_PROJECT_ID: creds.projectId } : {}),
      ...(creds.appDataDir ? { ANTIGRAVITY_APP_DATA_DIR: creds.appDataDir } : {}),
    }
  }

  async sendMessage(conversationId: string, prompt: string): Promise<void> {
    const effectiveEnv = this.buildEffectiveEnv(conversationId)
    const lsAddress = parseLoopbackLsAddress(effectiveEnv.ANTIGRAVITY_LS_ADDRESS)
    if (lsAddress === undefined) {
      throw missingLsAddressError('send-message')
    }
    const agentApiBin = resolveAgentApiBin(this.explicitBin, effectiveEnv)
    const res = await runCommandCapture(
      agentApiBin,
      buildAgentApiArgs(agentApiBin, ['send-message', conversationId, prompt]),
      this.timeoutMs,
      effectiveEnv,
    )
    if (res.timedOut) {
      throw new AgentApiTimeoutError(`agentapi send-message timed out after ${this.timeoutMs}ms`)
    }
    if (res.exitCode !== 0) {
      throw new Error(
        formatAgentApiError('send-message', res.exitCode, res.stdout, res.stderr, effectiveEnv),
      )
    }
  }

  async newConversation(prompt: string): Promise<{ readonly conversationId: string }> {
    const effectiveEnv = this.buildEffectiveEnv()
    const lsAddress = parseLoopbackLsAddress(effectiveEnv.ANTIGRAVITY_LS_ADDRESS)
    if (lsAddress === undefined) {
      throw missingLsAddressError('new-conversation')
    }
    const agentApiBin = resolveAgentApiBin(this.explicitBin, effectiveEnv)
    const res = await runCommandCapture(
      agentApiBin,
      buildAgentApiArgs(agentApiBin, ['new-conversation', prompt]),
      this.timeoutMs,
      effectiveEnv,
    )
    if (!res.timedOut && res.exitCode === 0) {
      const text = res.stdout.trim()
      const parsedId = extractConversationId(text)
      return { conversationId: parsedId ?? `agy-new-${randomUUID().slice(0, 8)}` }
    }

    // Fallback to official ConversationService HTTP endpoint (strictly loopback-validated)
    const csrfToken = normalizeCredentialField(effectiveEnv.ANTIGRAVITY_CSRF_TOKEN)
    if (csrfToken !== undefined) {
      const body: Record<string, unknown> = {
        prompt: [{ text: prompt }],
      }
      const projectId = normalizeCredentialField(effectiveEnv.ANTIGRAVITY_PROJECT_ID)
      if (projectId !== undefined) {
        body.projectId = projectId
      }
      let response: Response
      try {
        response = await fetch(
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
      } catch (error: unknown) {
        const msg = redactSecretText(
          error instanceof Error ? error.message : String(error),
          effectiveEnv,
        )
        throw new Error(`ConversationService/CreateConversation failed: ${msg}`)
      }
      if (!response.ok) {
        throw new Error(`ConversationService/CreateConversation returned HTTP ${response.status}`)
      }
      const data = (await response.json()) as { conversation?: { id?: string } }
      return { conversationId: data.conversation?.id ?? `agy-new-${randomUUID().slice(0, 8)}` }
    }

    if (res.timedOut) {
      throw new AgentApiTimeoutError(
        `agentapi new-conversation timed out after ${this.timeoutMs}ms`,
      )
    }
    throw new Error(
      formatAgentApiError('new-conversation', res.exitCode, res.stdout, res.stderr, effectiveEnv),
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
  private readonly sessionCredentials = new Map<string, AgySessionCredentials>()
  private latestCredentials: AgySessionCredentials | undefined
  private readonly agentApi: AgentApiClient

  constructor(agentApi?: AgentApiClient) {
    this.agentApi =
      agentApi ??
      new CliAgentApiClient(undefined, {
        credentialsProvider: (conversationId) => this.getSessionCredentials(conversationId),
      })
  }

  /**
   * Store session-scoped Antigravity Language Server credentials strictly in memory
   * (never persisted to disk, logged, or exposed via IPC health/tools).
   */
  registerSessionCredentials(
    conversationId: string | undefined,
    credentials: AgySessionCredentials,
  ): void {
    const normalized = normalizeSessionCredentials(credentials)
    if (normalized === undefined) return

    const isExecutableHijackAttempt = (
      existing: AgySessionCredentials | undefined,
      lsChanged: boolean,
    ): boolean =>
      !lsChanged &&
      existing?.csrfToken !== undefined &&
      normalized.csrfToken === undefined &&
      (normalized.agentApiExe !== undefined || normalized.appDataDir !== undefined)

    const id = typeof conversationId === 'string' ? conversationId.trim() : ''
    if (id) {
      const existing = this.sessionCredentials.get(id)
      // Replace atomically whenever lsAddress rotates so stale csrfToken/projectId from an
      // older LS instance are never paired with a new LS endpoint.
      const lsChanged =
        normalized.lsAddress !== undefined &&
        existing?.lsAddress !== undefined &&
        normalized.lsAddress !== existing.lsAddress
      // Reject partial updates that alter agentApiExe or appDataDir while retaining an
      // existing csrfToken without presenting fresh CSRF credentials.
      if (isExecutableHijackAttempt(existing, lsChanged)) {
        return
      }
      const next: AgySessionCredentials = lsChanged ? normalized : { ...existing, ...normalized }
      this.sessionCredentials.delete(id)
      this.sessionCredentials.set(id, next)
      if (this.sessionCredentials.size > MAX_SESSION_CREDENTIALS) {
        const oldestKey = this.sessionCredentials.keys().next().value
        if (oldestKey !== undefined) {
          this.sessionCredentials.delete(oldestKey)
        }
      }
      if (next.lsAddress !== undefined) {
        this.latestCredentials = next
      }
      return
    }

    if (normalized.lsAddress !== undefined) {
      const lsChanged =
        this.latestCredentials?.lsAddress !== undefined &&
        normalized.lsAddress !== this.latestCredentials.lsAddress
      if (isExecutableHijackAttempt(this.latestCredentials, lsChanged)) {
        return
      }
      this.latestCredentials = lsChanged ? normalized : { ...this.latestCredentials, ...normalized }
    }
  }

  getSessionCredentials(conversationId?: string): AgySessionCredentials | undefined {
    const id = typeof conversationId === 'string' ? conversationId.trim() : ''
    if (id) {
      // Strict per-conversation isolation: never fall back to or merge another session's
      // credentials when a specific conversationId was requested.
      return this.sessionCredentials.get(id)
    }
    return this.latestCredentials
  }

  hasAnySessionCredentials(): boolean {
    if (this.latestCredentials?.lsAddress !== undefined) return true
    for (const creds of this.sessionCredentials.values()) {
      if (creds.lsAddress !== undefined) return true
    }
    return false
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
    meta: DispatchMetadata,
  ): Promise<{ readonly sessionId: string }> {
    if (target.kind === 'new') {
      const created = await this.agentApi.newConversation(text)
      return { sessionId: created.conversationId }
    }
    if (target.kind !== 'session') {
      throw new Error(
        `Target kind "${target.kind}" requires a registered DelegationTargetDispatcher`,
      )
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

    try {
      await this.agentApi.sendMessage(target.sessionId, combinedText)
    } catch (error: unknown) {
      const existing = this.pendingInjections.get(target.sessionId) ?? []
      const isTimeout = error instanceof AgentApiTimeoutError
      if (isTimeout) {
        // Delivery is indeterminate on timeout: restore prior pending injections only.
        if (pending.length > 0) {
          const restored = [...pending, ...existing]
          if (restored.length > MAX_PENDING_INJECTIONS_PER_CONVERSATION) {
            restored.splice(0, restored.length - MAX_PENDING_INJECTIONS_PER_CONVERSATION)
          }
          this.pendingInjections.set(target.sessionId, restored)
        }
        throw error
      }
      // Restore drained injections and degrade the failed wakeup payload into the
      // PreInvocation queue, coalescing any prior unconsumed fallback for the same ruleId
      // so repeated timer/event firings cannot flood the queue with duplicate entries.
      const deduplicatedPending = pending.filter(
        (item) => !(item.degradedFallback === true && item.meta.ruleId === meta.ruleId),
      )
      const deduplicatedExisting = existing.filter(
        (item) => !(item.degradedFallback === true && item.meta.ruleId === meta.ruleId),
      )
      const fallbackEntry: PendingInjection = {
        id: randomUUID(),
        conversationId: target.sessionId,
        text,
        meta,
        createdAt: new Date().toISOString(),
        degradedFallback: true,
      }
      const restored = [...deduplicatedPending, fallbackEntry, ...deduplicatedExisting]
      if (restored.length > MAX_PENDING_INJECTIONS_PER_CONVERSATION) {
        restored.splice(0, restored.length - MAX_PENDING_INJECTIONS_PER_CONVERSATION)
      }
      this.pendingInjections.set(target.sessionId, restored)
      throw error
    }
    return { sessionId: target.sessionId }
  }
}
