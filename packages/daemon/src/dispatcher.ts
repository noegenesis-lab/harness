import type { DispatchMetadata, RuleTarget, SessionDispatcher } from '@noegenesis/harness-core'
import type { DaemonTraceStore } from './storage-port.js'

export interface HostReverseDispatchHandler {
  inject?(
    sessionId: string,
    text: string,
    meta: DispatchMetadata,
  ): Promise<{ readonly delivered: boolean; readonly sessionId?: string }>
  wakeup(
    sessionId: string,
    mode: 'followup' | 'steer',
    text: string,
    meta: DispatchMetadata,
  ): Promise<{ readonly sessionId: string }>
}

/**
 * Central host session dispatcher bridging `WakeupService` rule decisions to connected
 * thin host adapters (`dsh`, `pi`, `agy`, `codex`) without violating attention inversion.
 */
export class CentralSessionDispatcher implements SessionDispatcher {
  private readonly handlers = new Map<string, HostReverseDispatchHandler>()

  constructor(private readonly traces: DaemonTraceStore) {}

  registerHost(hostId: string, handler: HostReverseDispatchHandler): void {
    this.handlers.set(hostId, handler)
  }

  unregisterHost(hostId: string): void {
    this.handlers.delete(hostId)
  }

  listConnectedHosts(): string[] {
    return [...this.handlers.keys()]
  }

  async inject(
    target: RuleTarget,
    text: string,
    meta: DispatchMetadata,
  ): Promise<{ readonly delivered: boolean; readonly sessionId?: string }> {
    if (target.kind !== 'session') {
      return { delivered: false }
    }
    for (const handler of this.handlers.values()) {
      if (handler.inject === undefined) continue
      const res = await handler.inject(target.sessionId, text, meta)
      if (res.delivered) {
        return res
      }
    }
    return { delivered: false }
  }

  async wakeup(
    target: RuleTarget,
    mode: 'followup' | 'steer',
    text: string,
    meta: DispatchMetadata,
  ): Promise<{ readonly sessionId: string }> {
    if (target.kind === 'delegation') {
      throw new Error(
        `Delegation target "${target.delegationId}" requires DelegationService routing`,
      )
    }
    if (target.kind === 'new') {
      throw new Error('target.kind="new" is not yet supported by the central daemon dispatcher')
    }
    const entries = [...this.handlers.entries()]
    if (entries.length === 0) {
      throw new Error(
        `No host adapter is connected to deliver ${mode} to session "${target.sessionId}"`,
      )
    }
    let lastError: unknown
    for (const [hostId, handler] of entries) {
      try {
        const res = await handler.wakeup(target.sessionId, mode, text, meta)
        this.traces.append({
          type: 'wakeup',
          sessionId: res.sessionId,
          ruleId: meta.ruleId,
          payload: { mode, hostId, ruleName: meta.ruleName, triggerKind: meta.triggerKind },
        })
        return res
      } catch (error: unknown) {
        lastError = error
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new Error(`Failed to dispatch ${mode} to session "${target.sessionId}"`)
  }
}
