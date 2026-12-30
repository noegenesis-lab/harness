import type {
  DelegationRecord,
  RuleRecord,
  RuleTarget,
  ScriptRecord,
  ScriptSource,
  StagedContextRecord,
  StreamSourceRecord,
  TriggerKind,
} from '../domain/types.js'

export interface WakeupStateRepository {
  listScripts(): ScriptRecord[]
  getScript(id: string): ScriptRecord | undefined
  putScript(record: ScriptRecord): Promise<void>
  deleteScript(id: string): Promise<boolean>

  listStreamSources(): StreamSourceRecord[]
  getStreamSource(id: string): StreamSourceRecord | undefined
  putStreamSource(record: StreamSourceRecord): Promise<void>
  deleteStreamSource(id: string): Promise<boolean>

  listRules(): RuleRecord[]
  getRule(id: string): RuleRecord | undefined
  putRule(record: RuleRecord): Promise<void>
  deleteRule(id: string): Promise<boolean>

  listStagedContexts(scopeKey?: string): StagedContextRecord[]
  putStagedContext(record: StagedContextRecord): Promise<void>
  deleteStagedContexts(ids: readonly string[]): Promise<void>
}

export interface DelegationRepository {
  listDelegations(): DelegationRecord[]
  getDelegation(id: string): DelegationRecord | undefined
  putDelegation(record: DelegationRecord): Promise<void>
  deleteDelegation(id: string): Promise<boolean>
}

export interface WakeupRepository extends WakeupStateRepository, DelegationRepository {}

export type HarnessRepository = WakeupRepository

export interface ScriptExecutionRequest {
  readonly source: ScriptSource
  readonly stdinJson: string
  readonly timeoutMs: number
  readonly maxStdoutBytes: number
  readonly signal?: AbortSignal
}

export interface ScriptExecutionResult {
  readonly exitCode: number | null
  readonly stdout: string
  readonly stderr: string
  readonly timedOut: boolean
  readonly durationMs: number
}

export interface ScriptRunner {
  run(request: ScriptExecutionRequest): Promise<ScriptExecutionResult>
}

export interface StreamSpawnRequest {
  readonly command: readonly string[]
  readonly cwd?: string
  readonly env?: Readonly<Record<string, string>>
  readonly onLine: (line: string) => void
  readonly onStderr: (chunk: string) => void
  readonly onExit: (code: number | null, signal: string | null) => void
}

export interface StreamProcessHandle {
  readonly pid?: number
  stop(): Promise<void>
}

export interface StreamProcessFactory {
  spawn(request: StreamSpawnRequest): StreamProcessHandle
}

export interface DispatchMetadata {
  readonly ruleId: string
  readonly ruleName: string
  readonly triggerKind: TriggerKind
}

export interface SessionDispatcher {
  /**
   * Inject non-waking context (`agent.inject`) when the target Agent is currently live.
   * Must NOT activate or wake an unloaded/idle Session.
   */
  inject(
    target: RuleTarget,
    text: string,
    meta: DispatchMetadata,
  ): Promise<{ readonly delivered: boolean; readonly sessionId?: string }>

  /**
   * Wake the target Session (`agent.followup` or `agent.steer`), resolving unloaded Sessions
   * or creating a new Session when `target.kind === 'new'`.
   */
  wakeup(
    target: RuleTarget,
    mode: 'followup' | 'steer',
    text: string,
    meta: DispatchMetadata,
  ): Promise<{ readonly sessionId: string }>
}

/**
 * Optional in-memory bridge allowing `WakeupService` to route `{ kind: 'delegation' }`
 * rule decisions directly to a managed child delegation (`DelegationService.send()`).
 */
export interface DelegationTargetDispatcher {
  injectDelegation?(
    delegationId: string,
    text: string,
    meta: DispatchMetadata,
  ): Promise<{ readonly delivered: boolean; readonly sessionId?: string }>

  wakeupDelegation(
    delegationId: string,
    mode: 'followup' | 'steer',
    text: string,
    meta: DispatchMetadata,
  ): Promise<{ readonly sessionId: string }>
}

export interface FileSystemPort {
  writeFile(filePath: string, content: string): Promise<void>
  readFile(filePath: string): Promise<string>
  exists(filePath: string): Promise<boolean>
  defaultScriptsDir(): string
  removeFile?(filePath: string): Promise<void>
  removeDir?(dirPath: string): Promise<void>
}

export interface Clock {
  now(): number
}

export interface Logger {
  info(message: string): void
  warn(message: string): void
  error(message: string): void
}

export const systemClock: Clock = {
  now: () => Date.now(),
}

export const noopLogger: Logger = {
  info() {},
  warn() {},
  error() {},
}
