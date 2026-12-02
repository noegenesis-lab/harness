import type { SchemaValidator } from '../domain/schema.ts'

export interface DshContentBlock {
  readonly type: 'text'
  readonly text: string
}

export interface DshUserMessage {
  readonly id: string
  readonly role: 'user'
  readonly content: readonly DshContentBlock[]
  readonly source: Readonly<Record<string, unknown> & { readonly kind: string }>
}

export interface DshSession {
  readonly id: string
}

export interface DshAgent {
  readonly id: string
  readonly session: DshSession
  inject(message: DshUserMessage): void
  followup(message: DshUserMessage): void
  steer(message: DshUserMessage): void
}

export interface DshAgentRegistry {
  get(id: string): DshAgent | undefined
  list(): readonly DshAgent[]
}

export type DshResolveAgentResult = { readonly agent: DshAgent } | { readonly error: unknown }

export interface DshSessionController {
  resolveAgent(sessionId: string): Promise<DshResolveAgentResult>
  create?(request: {
    readonly cwd?: string
    readonly agentPreset?: string
  }): Promise<{ readonly sessionId?: string; readonly id?: string; readonly agent?: DshAgent }>
}

export interface DshKvTable<V> {
  get(key: string): V | undefined
  entries(): IterableIterator<[string, V]>
  keys(): IterableIterator<string>
  readonly size: number
  put(key: string, value: V): Promise<void>
  delete(key: string): Promise<boolean>
  deleteMany?(keys: readonly string[]): Promise<number>
}

export interface DshDomainSpec {
  readonly name: string
  readonly version: number
  readonly tables: Record<string, { readonly valueSchema: SchemaValidator<unknown> }>
}

export interface DshStorageDomainHandle {
  table<V = unknown>(name: string): DshKvTable<V>
  close(): Promise<void>
}

export interface DshStorageDomainFacility {
  open(spec: DshDomainSpec): Promise<DshStorageDomainHandle>
}

export type DshJsonSchemaScalar = string | number | boolean | null
export type DshJsonSchemaType =
  | 'object'
  | 'array'
  | 'string'
  | 'number'
  | 'integer'
  | 'boolean'
  | 'null'

export interface DshJsonSchemaNode {
  readonly type?: DshJsonSchemaType
  readonly oneOf?: readonly DshJsonSchemaNode[]
  readonly properties?: Readonly<Record<string, DshJsonSchemaNode>>
  readonly required?: readonly string[]
  readonly additionalProperties?: boolean
  readonly items?: DshJsonSchemaNode
  readonly enum?: readonly DshJsonSchemaScalar[]
  readonly const?: DshJsonSchemaScalar
  readonly description?: string
  readonly title?: string
}

export interface DshToolRunContext {
  readonly agent?: DshAgent
  readonly signal: AbortSignal
}

export interface DshToolDefinition {
  readonly name: string
  readonly description: string
  readonly parameters: DshJsonSchemaNode & { readonly type: 'object' }
  readonly output: {
    readonly schema: DshJsonSchemaNode
    render(args: unknown, value: unknown): DshContentBlock[]
  }
  readonly isConcurrencySafe?: () => boolean
  execute(args: unknown, exec: DshToolRunContext): Promise<unknown>
}

export interface DshToolsService {
  register(definition: DshToolDefinition): () => void
}

export interface DshLogger {
  info?(message: string): void
  warn?(message: string): void
  error?(message: string): void
}

export interface DshContext {
  readonly agents: DshAgentRegistry
  readonly tools: DshToolsService
  readonly storageDomain?: DshStorageDomainFacility
  readonly sessionController?: DshSessionController
  readonly logger?: DshLogger
  get?(name: string): unknown
  inject?(deps: readonly string[], callback: (ctx: DshContext) => void): () => void
  on?(event: string, listener: (...args: unknown[]) => void): () => void
  effect(
    callback: () =>
      | void
      | (() => void | Promise<void>)
      | Promise<void | (() => void | Promise<void>)>,
    label?: string,
  ): () => void
}
