import { requestDaemon } from '@noegenesis/harness-core'
import type { AgySessionCredentials } from './agy-dispatcher.js'
import {
  type IpcRequester,
  type IpcRequestPayload,
  IpcTransportError,
  type PreInvocationHookResponse,
  type SessionStartHookResponse,
  type StopHookResponse,
  WakeupIpcClient,
} from './ipc.js'
import { type AgyPaths, defaultHomeSocketPath, resolveAgyPaths } from './paths.js'

export interface AntigravityHookInput {
  readonly conversationId?: string
  readonly hookEventName?: string
  readonly continuationActive?: boolean
  readonly terminationReason?: string
}

export interface RunHookOptions {
  readonly paths?: Partial<AgyPaths>
  readonly daemonSocketPath?: string
  readonly ipcClient?: IpcRequester
  readonly env?: NodeJS.ProcessEnv
}

const SESSION_START_IPC_TIMEOUT_MS = 2_000
const PRE_INVOCATION_IPC_TIMEOUT_MS = 2_000
const STOP_HOOK_IPC_TIMEOUT_MS = 12_000

/**
 * Extract Antigravity Language Server credentials from a Hook process environment.
 * Returned credentials are sent over local IPC to Sidecar memory only and never persisted.
 */
export function extractSessionCredentials(
  env: NodeJS.ProcessEnv = process.env,
): AgySessionCredentials | undefined {
  const lsAddress = env.ANTIGRAVITY_LS_ADDRESS?.trim()
  const csrfToken = env.ANTIGRAVITY_CSRF_TOKEN?.trim()
  const agentApiExe = env.ANTIGRAVITY_AGENTAPI_EXE?.trim()
  const projectId = env.ANTIGRAVITY_PROJECT_ID?.trim()
  const appDataDir = env.ANTIGRAVITY_APP_DATA_DIR?.trim()
  if (!lsAddress && !csrfToken && !agentApiExe && !projectId && !appDataDir) {
    return undefined
  }
  return {
    ...(lsAddress ? { lsAddress } : {}),
    ...(csrfToken ? { csrfToken } : {}),
    ...(agentApiExe ? { agentApiExe } : {}),
    ...(projectId ? { projectId } : {}),
    ...(appDataDir ? { appDataDir } : {}),
  }
}

function resolveConversationId(
  input: AntigravityHookInput | null | undefined,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const rawInputId =
    input !== null && input !== undefined && typeof input === 'object'
      ? input.conversationId
      : undefined
  const fromInput = typeof rawInputId === 'string' ? rawInputId.trim() : undefined
  if (fromInput) return fromInput
  const fromEnv =
    typeof env.ANTIGRAVITY_CONVERSATION_ID === 'string'
      ? env.ANTIGRAVITY_CONVERSATION_ID.trim()
      : undefined
  return fromEnv || undefined
}

async function sendHookIpc<T>(
  payload: IpcRequestPayload,
  timeoutMs: number,
  options?: RunHookOptions,
): Promise<T> {
  if (options?.ipcClient !== undefined) {
    return options.ipcClient.request<T>(payload, timeoutMs)
  }
  const resolved = resolveAgyPaths(options?.paths)
  const primaryClient = new WakeupIpcClient(resolved.socketPath)
  try {
    return await primaryClient.request<T>(payload, timeoutMs)
  } catch (error: unknown) {
    const hasExplicitPath =
      options?.paths?.socketPath !== undefined ||
      options?.paths?.dataDir !== undefined ||
      process.env.NOEMA_WAKEUP_SOCKET !== undefined ||
      process.env.NOEMA_WAKEUP_DATA_DIR !== undefined
    const fallbackSocket = defaultHomeSocketPath()
    if (
      error instanceof IpcTransportError &&
      !hasExplicitPath &&
      resolved.socketPath !== fallbackSocket
    ) {
      return new WakeupIpcClient(fallbackSocket).request<T>(payload, timeoutMs)
    }
    throw error
  }
}

/**
 * Executes the Antigravity `SessionStart` hook: reports `conversationId` and any inherited
 * Antigravity LS environment credentials into Sidecar memory so background `agentapi` wakeups
 * work even when the MCP server process does not inherit LS environment variables.
 * Fails open (`{}`) within milliseconds if the Sidecar is offline.
 */
export async function runSessionStartHook(
  input: AntigravityHookInput,
  options?: RunHookOptions,
): Promise<SessionStartHookResponse> {
  const env = options?.env ?? process.env
  const daemonSocket = options?.daemonSocketPath?.trim() || env.NOEMA_DAEMON_SOCKET?.trim()
  if (daemonSocket) return {}
  const conversationId = resolveConversationId(input, env)
  const credentials = extractSessionCredentials(env)
  if (!conversationId && credentials === undefined) return {}
  try {
    return await sendHookIpc<SessionStartHookResponse>(
      {
        method: 'hook/session-start',
        params: {
          ...(conversationId === undefined ? {} : { conversationId }),
          ...(credentials === undefined ? {} : { credentials }),
        },
      },
      SESSION_START_IPC_TIMEOUT_MS,
      options,
    )
  } catch {
    return {}
  }
}

/**
 * Executes the Antigravity `PreInvocation` hook: drains any non-waking `inject` context
 * queued in the Sidecar for `conversationId` and returns `injectSteps`.
 * Fails open (`{}`) within milliseconds if the Sidecar is offline.
 */
export async function runPreInvocationHook(
  input: AntigravityHookInput,
  options?: RunHookOptions,
): Promise<PreInvocationHookResponse> {
  const env = options?.env ?? process.env
  const daemonSocket = options?.daemonSocketPath?.trim() || env.NOEMA_DAEMON_SOCKET?.trim()
  if (daemonSocket) return {}
  const conversationId = resolveConversationId(input, env)
  if (!conversationId) return {}
  const credentials = extractSessionCredentials(env)
  try {
    return await sendHookIpc<PreInvocationHookResponse>(
      {
        method: 'hook/pre-invocation',
        params: {
          conversationId,
          ...(credentials === undefined ? {} : { credentials }),
        },
      },
      PRE_INVOCATION_IPC_TIMEOUT_MS,
      options,
    )
  } catch {
    return {}
  }
}

/**
 * Executes the Antigravity `Stop` hook: notifies the Sidecar that the turn is ending,
 * releasing reentry slots and running `turn_end` rules. If a rule wakes inline, returns
 * `{ decision: "continue", reason }`; otherwise fails open with `{ decision: "allow" }`.
 */
export async function runStopHook(
  input: AntigravityHookInput,
  options?: RunHookOptions,
): Promise<StopHookResponse> {
  const env = options?.env ?? process.env
  const conversationId = resolveConversationId(input, env)
  if (!conversationId) return { decision: 'allow' }
  const daemonSocket = options?.daemonSocketPath?.trim() || env.NOEMA_DAEMON_SOCKET?.trim()
  if (daemonSocket) {
    try {
      const releaseOnly =
        input.continuationActive === true || input.terminationReason === 'USER_CANCELED'
      await requestDaemon(
        daemonSocket,
        {
          method: releaseOnly ? 'session/release-locks' : 'session/turn-end',
          params: { sessionId: conversationId },
        },
        STOP_HOOK_IPC_TIMEOUT_MS,
      )
    } catch {
      // Fail open when central daemon is offline.
    }
    return { decision: 'allow' }
  }
  const credentials = extractSessionCredentials(env)
  try {
    return await sendHookIpc<StopHookResponse>(
      {
        method: 'hook/stop',
        params: {
          conversationId,
          ...(input.continuationActive === undefined
            ? {}
            : { continuationActive: input.continuationActive }),
          ...(input.terminationReason === undefined
            ? {}
            : { terminationReason: input.terminationReason }),
          ...(credentials === undefined ? {} : { credentials }),
        },
      },
      STOP_HOOK_IPC_TIMEOUT_MS,
      options,
    )
  } catch {
    return { decision: 'allow' }
  }
}
