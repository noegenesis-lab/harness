import type { ContextBlock, StagedContextRecord, TriggerKind } from './types.js'

export interface ComposeWakeupMessageInput {
  readonly ruleId: string
  readonly ruleName: string
  readonly triggerKind: TriggerKind
  readonly firedAt: string
  readonly action: 'inject' | 'followup' | 'steer'
  readonly prompt?: string
  readonly contextBlocks: readonly ContextBlock[]
  readonly stagedContexts: readonly StagedContextRecord[]
}

/**
 * Assemble the text payload injected into the DSH Agent via `inject`, `followup`, or `steer`.
 * Keeps framing minimal, explicit, and easy for the Agent to inspect and self-govern.
 */
export function composeWakeupMessage(input: ComposeWakeupMessageInput): string {
  const sections: string[] = []

  const headerLines = [
    `[AUTONOMOUS WAKEUP | action=${input.action}]`,
    `rule_id: ${input.ruleId}`,
    `rule_name: ${input.ruleName}`,
    `trigger: ${input.triggerKind}`,
    `fired_at: ${input.firedAt}`,
  ]
  sections.push(headerLines.join('\n'))

  if (input.prompt !== undefined && input.prompt.trim().length > 0) {
    sections.push(input.prompt.trim())
  }

  for (const block of input.contextBlocks) {
    if (block.content.trim().length === 0) continue
    if (block.title !== undefined && block.title.trim().length > 0) {
      sections.push(`### ${block.title.trim()}\n${block.content.trim()}`)
    } else {
      sections.push(block.content.trim())
    }
  }

  if (input.stagedContexts.length > 0) {
    const stagedLines = ['### Staged Context']
    for (const item of input.stagedContexts) {
      const label = item.title ? `${item.title} (${item.ruleName})` : item.ruleName
      stagedLines.push(`#### ${label} @ ${item.createdAt}\n${item.content.trim()}`)
    }
    sections.push(stagedLines.join('\n\n'))
  }

  return sections.join('\n\n')
}
