import type { WakeupRepository } from '@noegenesis/harness-core'
import type { TraceEventInput, TraceEventRecord, TraceQuery } from './trace-store.js'

export interface StateImportSummary {
  readonly scripts: number
  readonly streams: number
  readonly rules: number
  readonly staged: number
  readonly delegations: number
}

export type DaemonStorageBackend = 'sqlite' | 'turso'

export type DaemonStorageConfig =
  | {
      readonly kind: 'sqlite'
      readonly dbPath: string
    }
  | {
      readonly kind: 'turso'
      readonly url: string
      readonly authToken?: string
    }

export interface DaemonTraceStore {
  append(input: TraceEventInput): TraceEventRecord
  list(query?: TraceQuery): TraceEventRecord[]
  subscribe(listener: (event: TraceEventRecord) => void): () => void
  flush?(): Promise<void>
}

export interface DaemonStore extends WakeupRepository {
  readonly backend: DaemonStorageBackend
  readonly traces: DaemonTraceStore
  importFromStateJson(stateFilePath: string): Promise<StateImportSummary>
  flush?(): Promise<void>
  close(): Promise<void>
}
