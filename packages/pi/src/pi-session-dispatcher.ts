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
    _target: RuleTarget,
    text: string,
    meta: DispatchMetadata,
  ): Promise<{ readonly delivered: boolean; readonly sessionId?: string }> {
    await this.pi.sendMessage(
      {
        customType: 'noema-wakeup',
        content: text,
        display: true,
        details: meta,
      },
      { triggerTurn: false },
    )
    return { delivered: true, sessionId: this.getSessionId() }
  }

  async wakeup(
    _target: RuleTarget,
    mode: 'followup' | 'steer',
    text: string,
    _meta: DispatchMetadata,
  ): Promise<{ readonly sessionId: string }> {
    await this.pi.sendUserMessage(text, {
      deliverAs: mode === 'steer' ? 'steer' : 'followUp',
    })
    return { sessionId: this.getSessionId() }
  }
}
