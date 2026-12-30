import { randomUUID } from 'node:crypto'
import type { DispatchMetadata, RuleTarget, SessionDispatcher } from '@noegenesis/harness-core'
import type {
  DshAgent,
  DshAgentRegistry,
  DshSessionController,
  DshUserMessage,
} from './dsh-host-types.js'

function createWakeupUserMessage(text: string, meta: DispatchMetadata): DshUserMessage {
  return Object.freeze({
    id: randomUUID(),
    role: 'user',
    content: Object.freeze([Object.freeze({ type: 'text', text })]),
    source: Object.freeze({
      kind: 'noema-wakeup',
      ruleId: meta.ruleId,
      ruleName: meta.ruleName,
      triggerKind: meta.triggerKind,
    }),
  })
}

/**
 * Bridges WakeupService decisions onto DSH's `Agent.inject()`, `Agent.followup()`,
 * `Agent.steer()`, and `sessionController.resolveAgent()` / `create()`.
 */
export class DshSessionDispatcher implements SessionDispatcher {
  private sessionController: DshSessionController | undefined

  constructor(
    private readonly agents: DshAgentRegistry,
    sessionController?: DshSessionController,
  ) {
    this.sessionController = sessionController
  }

  setSessionController(controller: DshSessionController | undefined): void {
    this.sessionController = controller
  }

  async inject(
    target: RuleTarget,
    text: string,
    meta: DispatchMetadata,
  ): Promise<{ readonly delivered: boolean; readonly sessionId?: string }> {
    if (target.kind !== 'session') {
      return { delivered: false }
    }
    const agent = this.agents.get(target.sessionId)
    if (agent === undefined) {
      return { delivered: false }
    }
    agent.inject(createWakeupUserMessage(text, meta))
    return { delivered: true, sessionId: agent.session.id }
  }

  async wakeup(
    target: RuleTarget,
    mode: 'followup' | 'steer',
    text: string,
    meta: DispatchMetadata,
  ): Promise<{ readonly sessionId: string }> {
    const agent = await this.resolveTargetAgent(target)
    const message = createWakeupUserMessage(text, meta)
    if (mode === 'steer') {
      agent.steer(message)
    } else {
      agent.followup(message)
    }
    return { sessionId: agent.session.id }
  }

  private async resolveTargetAgent(target: RuleTarget): Promise<DshAgent> {
    if (target.kind === 'new') {
      if (this.sessionController?.create === undefined) {
        throw new Error(
          'Target kind "new" requires DSH sessionController.create, which is unavailable in this Host profile',
        )
      }
      const created = await this.sessionController.create({
        ...(target.cwd === undefined ? {} : { cwd: target.cwd }),
        ...(target.agentPreset === undefined ? {} : { agentPreset: target.agentPreset }),
      })
      if (created.agent !== undefined) return created.agent
      const newSessionId = created.sessionId ?? created.id
      if (newSessionId === undefined) {
        throw new Error('sessionController.create returned neither agent nor sessionId')
      }
      return this.resolveExistingSessionAgent(newSessionId)
    }
    if (target.kind === 'delegation') {
      throw new Error(
        `Target kind "delegation" ("${target.delegationId}") requires a registered DelegationTargetDispatcher`,
      )
    }
    return this.resolveExistingSessionAgent(target.sessionId)
  }

  private async resolveExistingSessionAgent(sessionId: string): Promise<DshAgent> {
    const live = this.agents.get(sessionId)
    if (live !== undefined) return live

    if (this.sessionController === undefined) {
      throw new Error(
        `Session "${sessionId}" is not currently loaded and sessionController is unavailable to activate it`,
      )
    }
    const resolved = await this.sessionController.resolveAgent(sessionId)
    if ('error' in resolved) {
      throw resolved.error instanceof Error ? resolved.error : new Error(String(resolved.error))
    }
    return resolved.agent
  }
}
