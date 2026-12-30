import {
  type BuiltinTriggerId,
  type ContextBlock,
  type ContextEvent,
  DEFAULT_DELEGATION_NOTIFY_PREVIEW_CHARS,
  type DelegationEventPayload,
  type DelegationGroupSummary,
  type WakeupScriptDecision,
  type WakeupScriptInput,
} from './types.js'

const SETTLEMENT_EVENT_TYPES = new Set(['turn_settled', 'failed', 'exited'])
const GROUP_NOTIFY_PREVIEW_CHARS = 400

function isDelegationPayload(value: unknown): value is DelegationEventPayload {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const obj = value as Record<string, unknown>
  return typeof obj.delegationId === 'string' && typeof obj.harness === 'string'
}

function asGroupSummary(value: unknown): DelegationGroupSummary | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const obj = value as Record<string, unknown>
  if (
    typeof obj.total === 'number' &&
    typeof obj.starting === 'number' &&
    typeof obj.running === 'number' &&
    typeof obj.idle === 'number' &&
    typeof obj.closed === 'number' &&
    typeof obj.cancelled === 'number' &&
    typeof obj.failed === 'number'
  ) {
    return obj as unknown as DelegationGroupSummary
  }
  return undefined
}

function formatDelegationEventBlock(
  event: ContextEvent,
  payload: DelegationEventPayload,
  maxPreviewChars: number,
): ContextBlock {
  const label = payload.name ? `${payload.name} (${payload.delegationId})` : payload.delegationId
  const titleParts = [`Delegation ${label}`, payload.harness, event.type ?? payload.status]
  if (payload.turnIndex !== undefined) {
    titleParts.push(`turn ${payload.turnIndex}`)
  }

  const lines: string[] = [
    `status: ${payload.status}${payload.ok === undefined ? '' : ` (ok=${payload.ok})`}${payload.aborted ? ' [aborted]' : ''}`,
  ]
  if (payload.groupId !== undefined) {
    lines.push(`groupId: ${payload.groupId}`)
  }
  if (payload.error !== undefined && payload.error.length > 0) {
    lines.push(`error: ${payload.error}`)
  }
  if (payload.outputFilePath !== undefined && payload.outputFilePath.length > 0) {
    lines.push(`fullOutputPath: ${payload.outputFilePath}`)
  }
  if (payload.outputPreview !== undefined && payload.outputPreview.length > 0) {
    if (payload.outputPreview.length > maxPreviewChars) {
      const clipped = payload.outputPreview.slice(0, maxPreviewChars)
      const turnHint = payload.turnIndex === undefined ? '' : `, turnIndex: ${payload.turnIndex}`
      const truncationNote =
        payload.outputFilePath !== undefined && payload.outputFilePath.length > 0
          ? `preview clipped at ${maxPreviewChars} chars; full output saved`
          : `truncated ${payload.outputPreview.length - maxPreviewChars} chars`
      lines.push(
        '',
        `${clipped}\n... [${truncationNote}; use delegate_manage(action: "read_output", delegationId: "${payload.delegationId}"${turnHint}, offset, maxChars)]`,
      )
    } else {
      lines.push('', payload.outputPreview)
    }
  }

  return {
    title: titleParts.join(' · '),
    content: lines.join('\n'),
  }
}

function evaluateDelegationNotify(input: WakeupScriptInput): WakeupScriptDecision {
  const mode = input.params.mode === 'on_group_settled' ? 'on_group_settled' : 'on_turn'
  const expectedGroupId =
    typeof input.params.groupId === 'string' ? input.params.groupId : undefined
  const expectedParentSessionId =
    typeof input.params.parentSessionId === 'string' ? input.params.parentSessionId : undefined
  const expectedDelegationId =
    typeof input.params.delegationId === 'string' ? input.params.delegationId : undefined
  const expectedParentDelegationId =
    typeof input.params.parentDelegationId === 'string'
      ? input.params.parentDelegationId
      : undefined

  const events = input.incomingEvents ?? []
  const relevant: Array<{ event: ContextEvent; payload: DelegationEventPayload }> = []

  for (const event of events) {
    if (event.type !== undefined && !SETTLEMENT_EVENT_TYPES.has(event.type)) {
      continue
    }
    if (!isDelegationPayload(event.payload)) continue
    if (expectedDelegationId !== undefined && event.payload.delegationId !== expectedDelegationId) {
      continue
    }
    if (mode === 'on_group_settled') {
      if (expectedGroupId !== undefined && event.payload.groupId !== expectedGroupId) {
        continue
      }
      if (
        expectedParentSessionId !== undefined &&
        event.payload.parentSessionId !== undefined &&
        event.payload.parentSessionId !== expectedParentSessionId
      ) {
        continue
      }
      if (
        expectedParentDelegationId !== undefined &&
        event.payload.parentDelegationId !== expectedParentDelegationId
      ) {
        continue
      }
      if (
        expectedParentDelegationId === undefined &&
        expectedParentSessionId !== undefined &&
        event.payload.parentDelegationId !== undefined
      ) {
        continue
      }
    }
    relevant.push({ event, payload: event.payload })
  }

  if (relevant.length === 0) {
    return {
      action: 'noop',
      flushStagedContext: false,
      deactivate: false,
    }
  }

  const previewCap =
    mode === 'on_group_settled'
      ? Math.min(DEFAULT_DELEGATION_NOTIFY_PREVIEW_CHARS, GROUP_NOTIFY_PREVIEW_CHARS)
      : DEFAULT_DELEGATION_NOTIFY_PREVIEW_CHARS
  const blocks = relevant.map(({ event, payload }) =>
    formatDelegationEventBlock(event, payload, previewCap),
  )

  if (mode === 'on_group_settled') {
    const latest = relevant[relevant.length - 1]
    const summary = latest ? asGroupSummary(latest.payload.groupSummary) : undefined
    const activeCount = summary ? summary.starting + summary.running : 0

    if (activeCount > 0) {
      return {
        action: 'stage',
        context: blocks,
        flushStagedContext: false,
        deactivate: false,
      }
    }

    const groupLabel = expectedGroupId ?? latest?.payload.groupId ?? 'delegation-group'
    const summaryText =
      summary === undefined
        ? ''
        : ` (total=${summary.total}, idle=${summary.idle}, failed=${summary.failed}, closed=${summary.closed})`

    return {
      action: 'followup',
      prompt: `All delegated tasks in group "${groupLabel}" have settled${summaryText}. Review the aggregated results below and decide whether to continue with delegate_send or close finished delegations.`,
      context: blocks,
      flushStagedContext: true,
      deactivate: false,
    }
  }

  const latest = relevant[relevant.length - 1]
  const targetLabel = latest?.payload.name
    ? `"${latest.payload.name}" (${latest.payload.delegationId})`
    : `"${latest?.payload.delegationId ?? 'unknown'}"`
  const eventLabel = latest?.event.type ?? latest?.payload.status ?? 'updated'

  return {
    action: 'followup',
    prompt: `Delegated ${latest?.payload.harness ?? 'subagent'} task ${targetLabel} emitted "${eventLabel}". Review the output below and reply via delegate_send or finalize with delegate_manage (action: "close").`,
    context: blocks,
    flushStagedContext: true,
    deactivate: false,
  }
}

/**
 * Pure in-process evaluator for built-in trigger presets (zero subprocess overhead).
 * Produces standard `WakeupScriptDecision` values routed through the exact same
 * rule-guard, staging, and dispatch pipeline as user-authored trigger scripts.
 */
export function evaluateBuiltinTrigger(
  builtin: BuiltinTriggerId,
  input: WakeupScriptInput,
): WakeupScriptDecision {
  switch (builtin) {
    case 'delegation_notify':
      return evaluateDelegationNotify(input)
  }
}
