import type { DelegationSendMode } from '../../../domain/types.js'
import type {
  DelegationDriver,
  DelegationDriverSpawnRequest,
  DelegationSessionHandle,
} from '../../../services/delegation-ports.js'
import { StdioChildSession } from '../../stdio/child-session.js'
import { JsonlTransport } from '../../stdio/jsonl-transport.js'
import { PendingRequests, settleAckResponse } from '../../stdio/pending-requests.js'
import { buildTurnMetrics } from '../turn-metrics.js'
import { ensureOverlayPatchFile, resolveDefaultDshRpcPluginUrl } from './overlay.js'

const DEFAULT_RPC_ACK_TIMEOUT_MS = 20_000
const DEFAULT_CLOSE_GRACE_MS = 1_000
const DEFAULT_CLOSE_RPC_TIMEOUT_MS = 500

export interface DshRpcDriverOptions {
  /** Override `dsh` launcher command (e.g. `['node', 'fake-dsh-rpc.mjs']` for tests). */
  readonly command?: readonly string[]
  /** Override DSH profile name (defaults to `'headless'`). */
  readonly profile?: string
  /** Override file:// URL of the `noema-dsh-rpc` Cordis plugin module. */
  readonly pluginModuleUrl?: string
  readonly ackTimeoutMs?: number
  readonly closeGraceMs?: number
}

/**
 * Built-in DelegationDriver for DeepSeek Harness (`dsh --profile headless --patch <overlay>`).
 * Uses the zero-dependency `noema-dsh-rpc` Cordis overlay plugin to expose long-lived
 * multi-turn JSONL stdio control (`prompt` / `followup` / `steer` / `abort` / `close`
 * and session resume) without requiring pre-installation into the target DSH profile.
 */
export class DshRpcDriver implements DelegationDriver {
  readonly harness = 'dsh' as const

  constructor(private readonly options: DshRpcDriverOptions = {}) {}

  async spawn(request: DelegationDriverSpawnRequest): Promise<DelegationSessionHandle> {
    let bin: string
    let args: string[]

    if (this.options.command !== undefined && this.options.command.length > 0) {
      const cmdBin = this.options.command[0]
      if (cmdBin === undefined || cmdBin.length === 0) {
        throw new Error('DshRpcDriver command must contain an executable')
      }
      bin = cmdBin
      args = [...this.options.command.slice(1), ...(request.extraArgs ?? [])]
    } else {
      const pluginUrl = this.options.pluginModuleUrl ?? resolveDefaultDshRpcPluginUrl()
      const patchPath = await ensureOverlayPatchFile(pluginUrl)
      const profile = this.options.profile ?? 'headless'
      bin = 'dsh'
      args = ['--profile', profile, '--patch', patchPath, ...(request.extraArgs ?? [])]
    }

    const ackTimeoutMs = this.options.ackTimeoutMs ?? DEFAULT_RPC_ACK_TIMEOUT_MS
    const closeGraceMs = this.options.closeGraceMs ?? DEFAULT_CLOSE_GRACE_MS

    let reqSeq = 0
    let remoteSessionId: string | undefined = request.resumeSessionId
    let running = false
    let settleEpoch = 0
    let turnStartedAt: number | undefined
    const pending = new PendingRequests<string, Record<string, unknown> | undefined>()

    let resolveReady: ((sid: string | undefined) => void) | undefined
    let rejectReady: ((err: Error) => void) | undefined
    const readyPromise = new Promise<string | undefined>((resolve, reject) => {
      resolveReady = resolve
      rejectReady = reject
    })

    const failReady = (error: Error) => {
      if (rejectReady !== undefined) {
        const rj = rejectReady
        rejectReady = undefined
        resolveReady = undefined
        rj(error)
      }
    }

    let transport!: JsonlTransport
    const session = new StdioChildSession({
      bin,
      args,
      cwd: request.cwd,
      env: {
        ...process.env,
        ...(request.env ?? {}),
        NOEMA_DSH_RPC_CWD: request.cwd,
        ...(request.resumeSessionId === undefined
          ? {}
          : { NOEMA_DSH_RPC_RESUME_SESSION_ID: request.resumeSessionId }),
        ...(request.model === undefined ? {} : { NOEMA_DSH_RPC_MODEL: request.model }),
      },
      onStdoutChunk: (chunk) => transport.push(chunk),
      onExit: ({ code, signal, stderrTail, expectedClose }) => {
        transport.flush()
        const msg = `DSH RPC process exited (code=${code ?? 'null'}, signal=${signal ?? 'none'})${stderrTail.trim() ? `: ${stderrTail.trim()}` : ''}`
        failReady(new Error(msg))
        pending.rejectAll(msg)
        if (!expectedClose) {
          request.onExit(code, signal, stderrTail)
        }
      },
    })

    transport = new JsonlTransport(session, 'DSH RPC', (record) => {
      if (record.type === 'ready') {
        const sid = typeof record.sessionId === 'string' ? record.sessionId : undefined
        if (sid !== undefined && sid.length > 0) {
          remoteSessionId = sid
          request.onSessionId(sid)
        }
        if (resolveReady !== undefined) {
          const rs = resolveReady
          resolveReady = undefined
          rejectReady = undefined
          rs(sid)
        }
        return
      }

      if (record.type === 'response') {
        settleAckResponse(pending, record, 'DSH RPC command')
        return
      }

      if (record.type === 'turn_settled') {
        running = false
        settleEpoch += 1
        const sid = typeof record.sessionId === 'string' ? record.sessionId : undefined
        if (sid !== undefined && sid.length > 0) {
          remoteSessionId = sid
          request.onSessionId(sid)
        }
        const text = typeof record.text === 'string' ? record.text : ''
        const aborted = record.aborted === true
        const error = typeof record.error === 'string' ? record.error : undefined
        const ok = typeof record.ok === 'boolean' ? record.ok : !aborted && error === undefined
        const rawMetrics =
          typeof record.metrics === 'object' && record.metrics !== null
            ? (record.metrics as Record<string, unknown>)
            : undefined
        const metrics = buildTurnMetrics({
          durationMs:
            typeof rawMetrics?.durationMs === 'number'
              ? rawMetrics.durationMs
              : turnStartedAt === undefined
                ? undefined
                : Date.now() - turnStartedAt,
          usage: rawMetrics ?? record.usage,
          toolCallCount:
            typeof rawMetrics?.toolCallCount === 'number' ? rawMetrics.toolCallCount : undefined,
          model: rawMetrics?.model ?? record.model ?? request.model,
        })
        turnStartedAt = undefined
        request.onTurnSettled({
          ok,
          text,
          aborted,
          ...(error === undefined ? {} : { error }),
          ...(remoteSessionId === undefined ? {} : { remoteSessionId }),
          ...(metrics === undefined ? {} : { metrics }),
        })
      }
    })

    const sendRpc = (
      type: string,
      fields: Record<string, unknown> = {},
      timeoutMs = ackTimeoutMs,
    ): Promise<Record<string, unknown> | undefined> => {
      reqSeq += 1
      const id = `noema-dsh-${reqSeq}`
      return pending.register(
        id,
        type,
        {
          timeoutMs,
          timeoutMessage: `DSH RPC command "${type}" timed out after ${timeoutMs}ms`,
        },
        () => transport.send({ id, type, ...fields }),
      )
    }

    const readyTimer = setTimeout(() => {
      failReady(new Error(`DSH RPC worker did not become ready within ${ackTimeoutMs}ms`))
    }, ackTimeoutMs)
    readyTimer.unref?.()

    try {
      await readyPromise
      clearTimeout(readyTimer)
    } catch (error: unknown) {
      clearTimeout(readyTimer)
      await session.forceTerminate()
      throw error
    }

    return {
      get remoteSessionId() {
        return remoteSessionId
      },

      async send(message: string, mode: DelegationSendMode = 'prompt'): Promise<void> {
        if (session.closed) throw new Error('DSH RPC session is closed')
        const rpcType = mode === 'steer' ? 'steer' : running ? 'followup' : 'prompt'
        const epochBefore = settleEpoch
        if (turnStartedAt === undefined) turnStartedAt = Date.now()
        await sendRpc(rpcType, { message })
        if (settleEpoch === epochBefore) {
          running = true
        }
      },

      async abort(): Promise<void> {
        if (session.closed) return
        await sendRpc('abort')
      },

      async close(): Promise<void> {
        if (session.closed) return
        session.expectExit()
        try {
          await sendRpc('close', {}, DEFAULT_CLOSE_RPC_TIMEOUT_MS)
        } catch {
          // Process may have exited immediately on close.
        }
        session.markClosing()
        pending.rejectAll('DSH RPC session closed')
        await session.gracefulClose(closeGraceMs)
      },
    }
  }
}
