import type {
  CustomCliProtocol,
  DelegationHarness,
  DelegationSendMode,
  TurnMetrics,
} from '../domain/types.js'

export interface DelegationTurnResult {
  readonly ok: boolean
  readonly text: string
  readonly aborted?: boolean
  readonly error?: string
  readonly remoteSessionId?: string
  readonly usage?: Readonly<Record<string, unknown>>
  readonly metrics?: TurnMetrics
  /**
   * True when the driver still has locally queued prompts that will settle in
   * subsequent `onTurnSettled` callbacks (FIFO). False/omitted means the driver
   * has drained all queued work and is now idle.
   */
  readonly hasQueuedTurns?: boolean
}

export interface DelegationSessionHandle {
  readonly remoteSessionId: string | undefined
  send(message: string, mode?: DelegationSendMode): Promise<void>
  abort(): Promise<void>
  close(): Promise<void>
}

export interface DelegationDriverSpawnRequest {
  readonly delegationId: string
  readonly cwd: string
  readonly model?: string
  readonly resumeSessionId?: string
  readonly extraArgs?: readonly string[]
  readonly customCommand?: readonly string[]
  readonly customProtocol?: CustomCliProtocol
  readonly env?: Readonly<Record<string, string>>
  readonly onSessionId: (remoteSessionId: string) => void
  readonly onTurnSettled: (result: DelegationTurnResult) => void
  readonly onProgress?: (summary: string) => void
  readonly onExit: (code: number | null, signal: string | null, stderrTail: string) => void
}

export interface DelegationDriver {
  readonly harness: DelegationHarness
  spawn(request: DelegationDriverSpawnRequest): Promise<DelegationSessionHandle>
}
