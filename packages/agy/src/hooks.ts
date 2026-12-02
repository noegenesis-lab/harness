import {
  type IpcRequester,
  type PreInvocationHookResponse,
  type StopHookResponse,
  WakeupIpcClient,
} from './ipc.js'
import { type AgyPaths, resolveAgyPaths } from './paths.js'

export interface AntigravityHookInput {
  readonly conversationId?: string
  readonly hookEventName?: string
  readonly continuationActive?: boolean
}

export interface RunHookOptions {
  readonly paths?: Partial<AgyPaths>
  readonly ipcClient?: IpcRequester
}

const HOOK_IPC_TIMEOUT_MS = 2_000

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
  const client =
    options?.ipcClient ?? new WakeupIpcClient(resolveAgyPaths(options?.paths).socketPath)
  try {
    return await client.request<PreInvocationHookResponse>(
      {
        method: 'hook/pre-invocation',
        params: { conversationId: input.conversationId },
      },
      HOOK_IPC_TIMEOUT_MS,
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
  const client =
    options?.ipcClient ?? new WakeupIpcClient(resolveAgyPaths(options?.paths).socketPath)
  try {
    return await client.request<StopHookResponse>(
      {
        method: 'hook/stop',
        params: {
          conversationId: input.conversationId,
          ...(input.continuationActive === undefined
            ? {}
            : { continuationActive: input.continuationActive }),
        },
      },
      HOOK_IPC_TIMEOUT_MS,
    )
  } catch {
    return { decision: 'allow' }
  }
}
