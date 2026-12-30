import type { DispatchMetadata, RuleTarget, SessionDispatcher } from '@noegenesis/harness-core'
import type { PiExtensionAPI } from './pi-host-types.js'

/**
 * Bridges WakeupService decisions onto Pi Coding Agent's native messaging primitives:
 * - `inject` -> `pi.sendMessage(..., { triggerTurn: false })` (never wakes the agent)
 * - `followup` -> `pi.sendUserMessage(text, { deliverAs: 'followUp' })`
 * - `steer` -> `pi.sendUserMessage(text, { deliverAs: 'steer' })`
 */
export class PiSessionDispatcher implements SessionDispatcher {
  constructor(
    private readonly pi: PiExtensionAPI,
    private readonly getSessionId: () => string,
  ) {}

  async inject(
    target: RuleTarget,
    text: string,
    meta: DispatchMetadata,
  ): Promise<{ readonly delivered: boolean; readonly sessionId?: string }> {
    const activeSessionId = this.getSessionId()
    if (target.kind !== 'session' || target.sessionId !== activeSessionId) {
      return { delivered: false }
    }
    await this.pi.sendMessage(
      {
        customType: 'noema-wakeup',
        content: text,
        display: true,
        details: meta,
      },
      { triggerTurn: false },
    )
    return { delivered: true, sessionId: activeSessionId }
  }

  async wakeup(
    target: RuleTarget,
    mode: 'followup' | 'steer',
    text: string,
    _meta: DispatchMetadata,
  ): Promise<{ readonly sessionId: string }> {
    if (target.kind !== 'session') {
      throw new Error(
        `Target kind "${target.kind}" is not supported by the Pi session dispatcher; target the active session instead`,
      )
    }
    const activeSessionId = this.getSessionId()
    if (target.sessionId !== activeSessionId) {
      throw new Error(
        `Target session "${target.sessionId}" is not the active Pi session "${activeSessionId}"`,
      )
    }
    await this.pi.sendUserMessage(text, {
      deliverAs: mode === 'steer' ? 'steer' : 'followUp',
    })
    return { sessionId: activeSessionId }
  }
}
