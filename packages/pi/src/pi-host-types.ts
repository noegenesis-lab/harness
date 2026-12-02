import type { ToolJsonSchemaNode } from '@noegenesis/harness-core'

export interface PiTextContent {
  readonly type: 'text'
  readonly text: string
}

export interface PiToolResult {
  readonly content: readonly PiTextContent[]
  readonly details?: unknown
}

export interface PiExtensionContext {
  readonly sessionId?: string
  readonly cwd?: string
}

export interface PiToolDefinition {
  readonly name: string
  readonly label: string
  readonly description: string
  readonly parameters: ToolJsonSchemaNode & { readonly type: 'object' }
  execute(
    toolCallId: string,
    params: unknown,
    signal: AbortSignal | undefined,
    onUpdate: ((partial: PiToolResult) => void) | undefined,
    ctx: PiExtensionContext | undefined,
  ): Promise<PiToolResult>
}

export interface PiCustomMessage {
  readonly customType: string
  readonly content: string
  readonly display?: boolean
  readonly details?: unknown
}

export interface PiSendMessageOptions {
  readonly triggerTurn?: boolean
  readonly deliverAs?: 'steer' | 'followUp'
}

export interface PiSendUserMessageOptions {
  readonly deliverAs?: 'steer' | 'followUp'
  readonly expandPromptTemplates?: boolean
}

export interface PiExtensionAPI {
  registerTool(definition: PiToolDefinition): void
  sendMessage(message: PiCustomMessage, options?: PiSendMessageOptions): void | Promise<void>
  sendUserMessage(content: string, options?: PiSendUserMessageOptions): void | Promise<void>
  on(
    event: string,
    handler: (event: unknown, ctx?: PiExtensionContext) => void | Promise<void>,
  ): void
}
