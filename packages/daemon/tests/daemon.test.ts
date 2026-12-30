import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  DelegationDriver,
  DelegationDriverSpawnRequest,
  DelegationSessionHandle,
  DelegationTurnResult,
} from '@noegenesis/harness-core'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DaemonIpcClient,
  type LibSqlClientLike,
  openDaemonStore,
  resolveDaemonPaths,
  resolveStorageConfig,
  SqliteWakeupRepository,
  startCentralDaemon,
  summarizeMetrics,
  type TraceEventRecord,
  TursoWakeupRepository,
} from '../src/index.js'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

function createFakeDriver(harness: 'pi' | 'agy' | 'dsh' | 'codex' | 'custom') {
  const spawned: Array<{
    req: DelegationDriverSpawnRequest
    sent: Array<{ message: string; mode?: string }>
    closed: boolean
    settle(result: DelegationTurnResult): void
  }> = []
  const driver: DelegationDriver = {
    harness,
    async spawn(req) {
      const rec = {
        req,
        sent: [] as Array<{ message: string; mode?: string }>,
        closed: false,
        settle(result: DelegationTurnResult) {
          req.onTurnSettled(result)
        },
      }
      spawned.push(rec)
      const handle: DelegationSessionHandle = {
        remoteSessionId: `${harness}-${spawned.length}`,
        async send(message, mode) {
          rec.sent.push({ message, ...(mode === undefined ? {} : { mode }) })
        },
        async abort() {},
        async close() {
          rec.closed = true
        },
      }
      return handle
    },
  }
  return { driver, spawned }
}

function createMemoryLibSqlClient(): LibSqlClientLike {
  const kv = new Map<
    string,
    { collection: string; id: string; payload: string; updated_at: string }
  >()
  const traces: Array<Record<string, unknown>> = []
  return {
    async execute(stmt) {
      const sql = typeof stmt === 'string' ? stmt : stmt.sql
      const args = typeof stmt === 'string' ? [] : (stmt.args ?? [])
      const normalized = sql.replace(/\s+/g, ' ').trim()
      if (normalized.startsWith('CREATE ')) return { rows: [] }
      if (normalized.startsWith('INSERT INTO kv_records')) {
        const [collection, id, payload, updated_at] = args as [string, string, string, string]
        kv.set(`${collection}\0${id}`, { collection, id, payload, updated_at })
        return { rows: [], rowsAffected: 1 }
      }
      if (normalized.startsWith('DELETE FROM kv_records')) {
        const [collection, id] = args as [string, string]
        const deleted = kv.delete(`${collection}\0${id}`)
        return { rows: [], rowsAffected: deleted ? 1 : 0 }
      }
      if (normalized.startsWith('SELECT collection, id, payload FROM kv_records')) {
        return { rows: [...kv.values()] }
      }
      if (normalized.startsWith('INSERT INTO trace_events')) {
        const [
          seq,
          id,
          type,
          ts,
          root_run_id,
          delegation_id,
          parent_delegation_id,
          session_id,
          rule_id,
          harness,
          payload,
        ] = args
        traces.push({
          seq,
          id,
          type,
          ts,
          root_run_id,
          delegation_id,
          parent_delegation_id,
          session_id,
          rule_id,
          harness,
          payload,
        })
        return { rows: [], rowsAffected: 1 }
      }
      if (normalized.startsWith('SELECT seq, id, type, ts')) {
        const limit = Number(args[0] ?? 100)
        return { rows: [...traces].reverse().slice(0, limit) }
      }
      return { rows: [] }
    },
    async close() {},
  }
}

describe('@noegenesis/harness-daemon storage backends', () => {
  it('persists records, imports state.json idempotently, and queries traces in SQLite', async () => {
    const dir = await makeTempDir('noema-sqlite-')
    const dbPath = join(dir, 'daemon.sqlite')
    const statePath = join(dir, 'state.json')
    await writeFile(
      statePath,
      JSON.stringify({
        scripts: {},
        streams: {},
        rules: {},
        staged: {},
        delegations: {
          'del-legacy-1': {
            id: 'del-legacy-1',
            parentSessionId: 'sess-legacy',
            harness: 'pi',
            cwd: dir,
            status: 'idle',
            depth: 1,
            notifyMode: 'on_turn',
            turns: [
              {
                turnIndex: 1,
                sentAt: '2026-12-30T00:00:00.000Z',
                promptPreview: 'hi',
                settledAt: '2026-12-30T00:00:01.000Z',
                ok: true,
                outputPreview: 'ok',
                metrics: { durationMs: 250, inputTokens: 10, outputTokens: 5 },
              },
            ],
            createdAt: '2026-12-30T00:00:00.000Z',
            updatedAt: '2026-12-30T00:00:01.000Z',
          },
        },
      }),
    )

    const repo1 = new SqliteWakeupRepository(dbPath)
    const imported1 = await repo1.importFromStateJson(statePath)
    const imported2 = await repo1.importFromStateJson(statePath)
    expect(imported1.delegations).toBe(1)
    expect(imported2.delegations).toBe(1)
    repo1.traces.append({
      type: 'spawn',
      rootRunId: 'run-1',
      delegationId: 'del-legacy-1',
      harness: 'pi',
      payload: { name: 'legacy' },
    })
    await repo1.close()

    const repo2 = new SqliteWakeupRepository(dbPath)
    expect(repo2.listDelegations()).toHaveLength(1)
    expect(repo2.getDelegation('del-legacy-1')?.turns[0]?.metrics?.inputTokens).toBe(10)
    expect(repo2.traces.list({ rootRunId: 'run-1' })).toHaveLength(1)
    expect(summarizeMetrics(repo2.listDelegations()).totals).toMatchObject({
      turns: 1,
      durationMs: 250,
      inputTokens: 10,
      outputTokens: 5,
    })
    await repo2.close()
  })

  it('supports configurable Turso backend and fails clearly when @libsql/client is missing', async () => {
    const dir = await makeTempDir('noema-turso-')
    const paths = resolveDaemonPaths({ dataDir: dir })

    const sqliteCfg = resolveStorageConfig(paths, {})
    expect(sqliteCfg).toEqual({ kind: 'sqlite', dbPath: paths.dbPath })

    const tursoCfg = resolveStorageConfig(paths, {
      NOEMA_DAEMON_STORAGE: 'turso',
      NOEMA_TURSO_URL: 'libsql://example.turso.io',
      NOEMA_TURSO_AUTH_TOKEN: 'secret-token',
    })
    expect(tursoCfg).toEqual({
      kind: 'turso',
      url: 'libsql://example.turso.io',
      authToken: 'secret-token',
    })

    expect(() => resolveStorageConfig(paths, { NOEMA_DAEMON_STORAGE: 'bogus' })).toThrow(
      /Unsupported NOEMA_DAEMON_STORAGE/,
    )

    const client = createMemoryLibSqlClient()
    const store = await openDaemonStore(tursoCfg, client)
    expect(store.backend).toBe('turso')
    await store.putDelegation({
      id: 'del-t1',
      parentSessionId: 'sess-1',
      rootRunId: 'del-t1',
      harness: 'codex',
      cwd: dir,
      status: 'idle',
      depth: 1,
      notifyMode: 'on_turn',
      turns: [],
      createdAt: '2026-12-30T00:00:00.000Z',
      updatedAt: '2026-12-30T00:00:00.000Z',
    })
    store.traces.append({ type: 'spawn', rootRunId: 'del-t1', delegationId: 'del-t1' })
    await store.flush?.()
    await store.close()

    const reopened = await TursoWakeupRepository.open({ url: 'file::memory:', client })
    expect(reopened.getDelegation('del-t1')?.harness).toBe('codex')
    expect(reopened.traces.list({ rootRunId: 'del-t1' })).toHaveLength(1)
    await reopened.close()

    await expect(
      openDaemonStore({ kind: 'turso', url: 'libsql://missing.example' }),
    ).rejects.toThrow(/@libsql\/client/)
  })
})

describe('@noegenesis/harness-daemon end-to-end', () => {
  it('enforces single-instance lock, runs L0 -> L1 -> L2 with traces, HTTP/SSE, and cascade cancel', async () => {
    const dir = await makeTempDir('noema-daemon-e2e-')
    const agyFake = createFakeDriver('agy')
    const piFake = createFakeDriver('pi')
    const hostWakeups: Array<{ sessionId: string; mode: string; text: string }> = []
    const receivedSse: TraceEventRecord[] = []

    const daemon = await startCentralDaemon({
      paths: { dataDir: dir },
      http: { host: '127.0.0.1', port: 0 },
      drivers: [agyFake.driver, piFake.driver],
      delegationConfig: { defaultCwd: dir },
    })

    // Second daemon on the same socket path must fail cleanly.
    await expect(
      startCentralDaemon({
        paths: { dataDir: dir },
        http: false,
        drivers: [agyFake.driver],
      }),
    ).rejects.toThrow(/already hosted/)

    daemon.registerHost('test-host', {
      async wakeup(sessionId, mode, text) {
        hostWakeups.push({ sessionId, mode, text })
        return { sessionId }
      },
    })

    const client = new DaemonIpcClient(daemon.paths.socketPath)
    const health = await client.request<{ ok: boolean; backend: string; connectedHosts: string[] }>(
      {
        method: 'health',
      },
    )
    expect(health.ok).toBe(true)
    expect(health.backend).toBe('sqlite')
    expect(health.connectedHosts).toEqual(['test-host'])

    // Open live SSE subscription before spawning.
    const sseAbort = new AbortController()
    const sseTask = (async () => {
      const res = await fetch(`${daemon.httpUrl}/api/events`, { signal: sseAbort.signal })
      const reader = res.body?.getReader()
      if (!reader) return
      const decoder = new TextDecoder()
      let buf = ''
      try {
        for (;;) {
          const { value, done } = await reader.read()
          if (done) break
          buf += decoder.decode(value, { stream: true })
          let sep = buf.indexOf('\n\n')
          while (sep !== -1) {
            const block = buf.slice(0, sep)
            buf = buf.slice(sep + 2)
            const dataLine = block.split('\n').find((l) => l.startsWith('data: '))
            if (dataLine) {
              receivedSse.push(JSON.parse(dataLine.slice(6)) as TraceEventRecord)
            }
            sep = buf.indexOf('\n\n')
          }
        }
      } catch {
        // Expected on abort.
      }
    })()

    try {
      // L0 spawns L1 (agy without external push)
      const l1 = await client.request<{ delegationId: string; rootRunId: string; depth: number }>({
        method: 'tool/call',
        params: {
          name: 'delegate_spawn',
          args: { harness: 'agy', name: 'lead', prompt: 'lead task' },
          sessionId: 'sess-l0',
          callerHost: 'test-host',
        },
      })
      expect(l1.depth).toBe(1)
      expect(agyFake.spawned[0]?.req.env?.NOEMA_CALLER_DELEGATION_ID).toBe(l1.delegationId)

      // L1 spawns L2 with explicit callerDelegationId
      const l2 = await client.request<{
        delegationId: string
        rootRunId: string
        parentDelegationId: string
        depth: number
      }>({
        method: 'tool/call',
        params: {
          name: 'delegate_spawn',
          args: { harness: 'pi', name: 'worker', prompt: 'worker task' },
          callerDelegationId: l1.delegationId,
        },
      })
      expect(l2.depth).toBe(2)
      expect(l2.rootRunId).toBe(l1.delegationId)
      expect(l2.parentDelegationId).toBe(l1.delegationId)

      // L2 settles with metrics -> wakes L1 directly in-memory
      piFake.spawned[0]?.settle({
        ok: true,
        text: 'l2 done',
        metrics: { durationMs: 42, inputTokens: 100, outputTokens: 20, costUsd: 0.005, model: 'm' },
      })
      await new Promise((r) => setTimeout(r, 60))
      expect(agyFake.spawned[0]?.sent).toHaveLength(2)
      expect(agyFake.spawned[0]?.sent[1]?.message).toContain('l2 done')
      expect(hostWakeups).toHaveLength(0)

      // L1 settles -> wakes connected L0 host
      agyFake.spawned[0]?.settle({
        ok: true,
        text: 'l1 summary',
        metrics: { durationMs: 90, inputTokens: 60, outputTokens: 30 },
      })
      await new Promise((r) => setTimeout(r, 60))
      expect(hostWakeups).toHaveLength(1)
      expect(hostWakeups[0]?.sessionId).toBe('sess-l0')
      expect(hostWakeups[0]?.text).toContain('l1 summary')

      // Check HTTP API state, metrics, and traces
      const metricsResp = await fetch(`${daemon.httpUrl}/api/metrics/summary`)
      const metrics = (await metricsResp.json()) as {
        delegationCount: number
        totals: { inputTokens: number; outputTokens: number; costUsd: number }
      }
      expect(metrics.delegationCount).toBe(2)
      expect(metrics.totals.inputTokens).toBe(160)
      expect(metrics.totals.outputTokens).toBe(50)
      expect(metrics.totals.costUsd).toBeCloseTo(0.005)

      const tracesResp = await fetch(`${daemon.httpUrl}/api/traces?rootRunId=${l1.rootRunId}`)
      const tracesJson = (await tracesResp.json()) as { events: TraceEventRecord[] }
      const traceTypes = tracesJson.events.map((e) => e.type)
      expect(traceTypes).toContain('spawn')
      expect(traceTypes).toContain('turn_settled')
      expect(traceTypes).toContain('wakeup')
      expect(receivedSse.length).toBeGreaterThanOrEqual(3)

      // Cascade cancel entire run via HTTP API
      const cancelResp = await fetch(`${daemon.httpUrl}/api/runs/${l1.rootRunId}/cancel`, {
        method: 'POST',
      })
      const cancelled = (await cancelResp.json()) as {
        delegations: Array<{ id: string; status: string }>
      }
      expect(cancelled.delegations.map((d) => d.id)).toEqual([l2.delegationId, l1.delegationId])
      expect(cancelled.delegations.every((d) => d.status === 'cancelled')).toBe(true)
    } finally {
      sseAbort.abort()
      await sseTask.catch(() => {})
      await daemon.stop()
    }
  })
})
