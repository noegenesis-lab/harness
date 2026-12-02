import {
  type IpcRequester,
  type IpcRequestPayload,
  IpcTransportError,
  type PreInvocationHookResponse,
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
  readonly ipcClient?: IpcRequester
}

const PRE_INVOCATION_IPC_TIMEOUT_MS = 2_000
const STOP_HOOK_IPC_TIMEOUT_MS = 12_000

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
 * Executes the Antigravity `PreInvocation` hook: drains any non-waking `inject` context
 * queued in the Sidecar for `conversationId` and returns `injectSteps`.
 * Fails open (`{}`) within milliseconds if the Sidecar is offline.
 */
export async function runPreInvocationHook(
  input: AntigravityHookInput,
  options?: RunHookOptions,
): Promise<PreInvocationHookResponse> {
  if (!input.conversationId) return {}
  try {
    return await sendHookIpc<PreInvocationHookResponse>(
      {
        method: 'hook/pre-invocation',
        params: { conversationId: input.conversationId },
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
  if (!input.conversationId) return { decision: 'allow' }
  try {
    return await sendHookIpc<StopHookResponse>(
      {
        method: 'hook/stop',
        params: {
          conversationId: input.conversationId,
          ...(input.continuationActive === undefined
            ? {}
            : { continuationActive: input.continuationActive }),
          ...(input.terminationReason === undefined
            ? {}
            : { terminationReason: input.terminationReason }),
        },
      },
      STOP_HOOK_IPC_TIMEOUT_MS,
      options,
    )
  } catch {
    return { decision: 'allow' }
  }
}
