import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AgyAcpDriver,
  CodexAppServerDriver,
  createDelegationToolSpecs,
  type DelegationDriver,
  type DelegationDriverSpawnRequest,
  DelegationService,
  type DelegationSessionHandle,
  type DelegationTurnResult,
  DshRpcDriver,
  InMemoryWakeupRepository,
  LocalFileSystemPort,
  PiRpcDriver,
  parseDelegationRecord,
  parseRuleTarget,
  type RuleTarget,
  type ScriptExecutionRequest,
  type ScriptRunner,
  type SessionDispatcher,
  type StreamProcessFactory,
  WakeupService,
} from '../src/index.js'
import { buildTurnMetrics } from '../src/runtime/drivers/turn-metrics.js'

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

function createNoopScriptRunner(): ScriptRunner {
  return {
    async run(_req: ScriptExecutionRequest) {
      return {
        exitCode: 0,
        stdout: '{"action":"noop"}',
        stderr: '',
        timedOut: false,
        durationMs: 1,
      }
    },
  }
}

function createNoopStreamFactory(): StreamProcessFactory {
  return {
    spawn() {
      return {
        async stop() {},
      }
    },
  }
}

function createRecordingDispatcher() {
  const wakeups: Array<{ target: RuleTarget; mode: 'followup' | 'steer'; text: string }> = []
  const injects: Array<{ target: RuleTarget; text: string }> = []
  const dispatcher: SessionDispatcher = {
    async inject(target, text) {
      injects.push({ target, text })
      return {
        delivered: target.kind === 'session',
        ...(target.kind === 'session' ? { sessionId: target.sessionId } : {}),
      }
    },
    async wakeup(target, mode, text) {
      wakeups.push({ target, mode, text })
      return {
        sessionId:
          target.kind === 'session'
            ? target.sessionId
            : target.kind === 'delegation'
              ? target.delegationId
              : 'new-session',
      }
    },
  }
  return { dispatcher, wakeups, injects }
}

interface FakeHandleRecord {
  readonly req: DelegationDriverSpawnRequest
  readonly sent: Array<{ message: string; mode?: string }>
  closed: boolean
  settle(result: DelegationTurnResult): void
}

function createFakeDriver(
  harness: 'pi' | 'agy' | 'dsh' | 'codex' | 'custom',
  closeOrder?: string[],
) {
  const spawned: FakeHandleRecord[] = []
  const driver: DelegationDriver = {
    harness,
    async spawn(req) {
      const record: FakeHandleRecord = {
        req,
        sent: [],
        closed: false,
        settle(result) {
          req.onTurnSettled(result)
        },
      }
      spawned.push(record)
      const handle: DelegationSessionHandle = {
        remoteSessionId: `${harness}-remote-${spawned.length}`,
        async send(message, mode) {
          record.sent.push({ message, ...(mode === undefined ? {} : { mode }) })
        },
        async abort() {},
        async close() {
          record.closed = true
          closeOrder?.push(req.delegationId)
        },
      }
      return handle
    },
  }
  return { driver, spawned }
}

describe('phase 1 central daemon contracts', () => {
  it('parses delegation RuleTarget, lineage fields, and TurnMetrics strictly', () => {
    expect(parseRuleTarget({ kind: 'delegation', delegationId: 'del-l1' })).toEqual({
      kind: 'delegation',
      delegationId: 'del-l1',
    })
    expect(() => parseRuleTarget({ kind: 'delegation', delegationId: '   ' })).toThrow()

    const parsed = parseDelegationRecord({
      id: 'del-child',
      parentSessionId: 'sess-0',
      rootRunId: 'del-root',
      parentDelegationId: 'del-l1',
      callerHost: 'daemon',
      harness: 'pi',
      cwd: '/tmp',
      status: 'idle',
      depth: 2,
      notifyMode: 'on_turn',
      turns: [
        {
          turnIndex: 1,
          sentAt: '2026-12-30T00:00:00.000Z',
          promptPreview: 'hello',
          settledAt: '2026-12-30T00:00:01.000Z',
          ok: true,
          outputPreview: 'world',
          metrics: {
            durationMs: 120,
            inputTokens: 50,
            outputTokens: 20,
            cacheTokens: 10,
            costUsd: 0.0012,
            toolCallCount: 2,
            model: 'test-model',
          },
        },
      ],
      createdAt: '2026-12-30T00:00:00.000Z',
      updatedAt: '2026-12-30T00:00:01.000Z',
    })
    expect(parsed.rootRunId).toBe('del-root')
    expect(parsed.parentDelegationId).toBe('del-l1')
    expect(parsed.callerHost).toBe('daemon')
    expect(parsed.turns[0]?.metrics).toEqual({
      durationMs: 120,
      inputTokens: 50,
      outputTokens: 20,
      cacheTokens: 10,
      costUsd: 0.0012,
      toolCallCount: 2,
      model: 'test-model',
    })

    expect(() =>
      parseDelegationRecord({
        id: 'del-bad',
        parentSessionId: 'sess-0',
        harness: 'pi',
        cwd: '/tmp',
        status: 'idle',
        depth: 1,
        notifyMode: 'on_turn',
        turns: [
          {
            turnIndex: 1,
            sentAt: '2026-12-30T00:00:00.000Z',
            promptPreview: 'hello',
            metrics: { inputTokens: -1 },
          },
        ],
        createdAt: '2026-12-30T00:00:00.000Z',
        updatedAt: '2026-12-30T00:00:00.000Z',
      }),
    ).toThrow(/inputTokens/)
  })

  it('normalizes TurnMetrics without fabricating zeros for omitted fields', () => {
    expect(buildTurnMetrics({})).toBeUndefined()
    expect(
      buildTurnMetrics({
        durationMs: 42,
        toolCallCount: 0,
        usage: {
          input_tokens: 100,
          output_tokens: 25,
          cache_read_input_tokens: 10,
          cache_creation_input_tokens: 5,
        },
      }),
    ).toEqual({
      durationMs: 42,
      inputTokens: 100,
      outputTokens: 25,
      cacheTokens: 15,
    })
    expect(
      buildTurnMetrics({
        usage: { input: 10, output: 20, cost: { total: 0.05 } },
        model: 'pi-model',
      }),
    ).toEqual({
      inputTokens: 10,
      outputTokens: 20,
      costUsd: 0.05,
      model: 'pi-model',
    })
  })

  it('runs L0 -> L1 -> L2 recursive delegation routing through delegation_notify rules', async () => {
    const dir = await makeTempDir('noema-recursive-')
    const repo = new InMemoryWakeupRepository()
    const { dispatcher, wakeups } = createRecordingDispatcher()
    const fsPort = new LocalFileSystemPort(dir)
    const agyFake = createFakeDriver('agy')
    const piFake = createFakeDriver('pi')

    const wakeup = new WakeupService({
      repository: repo,
      runner: createNoopScriptRunner(),
      streamFactory: createNoopStreamFactory(),
      dispatcher,
      fs: fsPort,
    })
    const delegation = new DelegationService({
      repository: repo,
      wakeupService: wakeup,
      fs: fsPort,
      drivers: [agyFake.driver, piFake.driver],
      config: { defaultCwd: dir },
    })
    const tools = new Map(createDelegationToolSpecs(delegation).map((t) => [t.name, t]))
    const spawnTool = tools.get('delegate_spawn')
    if (spawnTool === undefined) throw new Error('delegate_spawn missing')

    // L0 spawns L1 (agy without external push)
    const l1 = (await spawnTool.execute(
      { harness: 'agy', name: 'lead', prompt: 'coordinate work' },
      { sessionId: 'sess-l0', callerHost: 'daemon' },
    )) as { delegationId: string; depth: number; rootRunId: string; callerHost?: string }

    expect(l1.depth).toBe(1)
    expect(l1.rootRunId).toBe(l1.delegationId)
    expect(l1.callerHost).toBe('daemon')
    expect(agyFake.spawned[0]?.req.env?.NOEMA_CALLER_DELEGATION_ID).toBe(l1.delegationId)
    expect(agyFake.spawned[0]?.req.env?.NOEMA_ROOT_RUN_ID).toBe(l1.delegationId)

    // Unknown callerDelegationId fails closed
    await expect(
      spawnTool.execute(
        { harness: 'pi', prompt: 'should fail' },
        { callerDelegationId: 'del-missing' },
      ),
    ).rejects.toThrow(/Caller delegation "del-missing" not found/)

    // L1 spawns L2 using explicit callerDelegationId (without passing parentSessionId)
    const l2 = (await spawnTool.execute(
      { harness: 'pi', name: 'worker', prompt: 'run check' },
      { callerDelegationId: l1.delegationId },
    )) as {
      delegationId: string
      depth: number
      rootRunId: string
      parentDelegationId?: string
      notifyRuleId?: string
    }

    expect(l2.depth).toBe(2)
    expect(l2.rootRunId).toBe(l1.delegationId)
    expect(l2.parentDelegationId).toBe(l1.delegationId)
    if (l2.notifyRuleId === undefined) throw new Error('notifyRuleId missing')
    expect(wakeup.getRule(l2.notifyRuleId)?.target).toEqual({
      kind: 'delegation',
      delegationId: l1.delegationId,
    })

    // Also spawn a manual-mode L2 child to verify attention inversion (no wakeup to L1 or L0)
    const l2Manual = await delegation.spawn({
      parentSessionId: '',
      callerDelegationId: l1.delegationId,
      harness: 'pi',
      name: 'silent',
      notify: 'manual',
      prompt: 'quiet task',
    })
    piFake.spawned[1]?.settle({ ok: true, text: 'silent done' })
    await new Promise((r) => setTimeout(r, 30))
    expect(agyFake.spawned[0]?.sent.length).toBe(1)
    expect(wakeups.length).toBe(0)
    expect(l2Manual.depth).toBe(2)

    // L2 settles with metrics -> wakes L1 via in-memory handle.send(), NOT L0 session
    piFake.spawned[0]?.settle({
      ok: true,
      text: 'worker result',
      metrics: { durationMs: 88, inputTokens: 120, outputTokens: 30, model: 'pi-1' },
    })
    await new Promise((r) => setTimeout(r, 40))

    expect(wakeups.length).toBe(0)
    expect(agyFake.spawned[0]?.sent.length).toBe(2)
    expect(agyFake.spawned[0]?.sent[1]?.message).toContain('worker result')
    expect(delegation.getDelegation(l2.delegationId)?.turns[0]?.metrics).toEqual({
      durationMs: 88,
      inputTokens: 120,
      outputTokens: 30,
      model: 'pi-1',
    })

    // L1 summarizes and settles -> wakes L0 session
    agyFake.spawned[0]?.settle({ ok: true, text: 'final summary' })
    await new Promise((r) => setTimeout(r, 40))
    expect(wakeups.length).toBe(1)
    expect(wakeups[0]?.target).toEqual({ kind: 'session', sessionId: 'sess-l0' })
    expect(wakeups[0]?.text).toContain('final summary')

    await delegation.dispose()
    await wakeup.dispose()
  })

  it('isolates on_group_settled groups across sibling L1 parents sharing the same groupId', async () => {
    const dir = await makeTempDir('noema-group-iso-')
    const repo = new InMemoryWakeupRepository()
    const { dispatcher, wakeups } = createRecordingDispatcher()
    const fsPort = new LocalFileSystemPort(dir)
    const fake = createFakeDriver('pi')

    const wakeup = new WakeupService({
      repository: repo,
      runner: createNoopScriptRunner(),
      streamFactory: createNoopStreamFactory(),
      dispatcher,
      fs: fsPort,
    })
    const delegation = new DelegationService({
      repository: repo,
      wakeupService: wakeup,
      fs: fsPort,
      drivers: [fake.driver],
      config: { defaultCwd: dir },
    })

    const l1a = await delegation.spawn({
      parentSessionId: 'sess-0',
      harness: 'pi',
      name: 'a',
      prompt: 'a',
    })
    const l1b = await delegation.spawn({
      parentSessionId: 'sess-0',
      harness: 'pi',
      name: 'b',
      prompt: 'b',
    })
    const c1 = await delegation.spawn({
      parentSessionId: '',
      callerDelegationId: l1a.delegationId,
      harness: 'pi',
      groupId: 'shared',
      notify: 'on_group_settled',
      prompt: 'c1',
    })
    const c2 = await delegation.spawn({
      parentSessionId: '',
      callerDelegationId: l1b.delegationId,
      harness: 'pi',
      groupId: 'shared',
      notify: 'on_group_settled',
      prompt: 'c2',
    })
    expect(c1.notifyRuleId).not.toBe(c2.notifyRuleId)

    fake.spawned[2]?.settle({ ok: true, text: 'from c1' })
    await new Promise((r) => setTimeout(r, 40))

    expect(fake.spawned[0]?.sent.length).toBe(2)
    expect(fake.spawned[0]?.sent[1]?.message).toContain('from c1')
    expect(fake.spawned[1]?.sent.length).toBe(1)
    expect(wakeups.length).toBe(0)

    await delegation.dispose()
    await wakeup.dispose()
  })

  it('enforces optional maxActiveAgents and cancels subtrees leaves-first', async () => {
    const dir = await makeTempDir('noema-limits-')
    const repo = new InMemoryWakeupRepository()
    const { dispatcher } = createRecordingDispatcher()
    const fsPort = new LocalFileSystemPort(dir)
    const closeOrder: string[] = []
    const fake = createFakeDriver('pi', closeOrder)

    const wakeup = new WakeupService({
      repository: repo,
      runner: createNoopScriptRunner(),
      streamFactory: createNoopStreamFactory(),
      dispatcher,
      fs: fsPort,
    })
    const delegation = new DelegationService({
      repository: repo,
      wakeupService: wakeup,
      fs: fsPort,
      drivers: [fake.driver],
      config: { defaultCwd: dir, maxActiveAgents: 3 },
    })

    const l1 = await delegation.spawn({
      parentSessionId: 'sess-0',
      harness: 'pi',
      name: 'l1',
      prompt: '1',
    })
    const l2a = await delegation.spawn({
      parentSessionId: '',
      callerDelegationId: l1.delegationId,
      harness: 'pi',
      name: 'l2a',
      prompt: '2a',
    })
    const l2b = await delegation.spawn({
      parentSessionId: '',
      callerDelegationId: l1.delegationId,
      harness: 'pi',
      name: 'l2b',
      prompt: '2b',
    })

    await expect(
      delegation.spawn({ parentSessionId: 'sess-0', harness: 'pi', name: 'overflow', prompt: 'x' }),
    ).rejects.toThrow(/maxActiveAgents/)

    const tools = new Map(createDelegationToolSpecs(delegation).map((t) => [t.name, t]))
    const manageTool = tools.get('delegate_manage')
    if (manageTool === undefined) throw new Error('delegate_manage missing')
    const cancelled = (await manageTool.execute(
      { action: 'cancel', delegationId: l1.delegationId, cascade: true },
      { sessionId: 'sess-0' },
    )) as { delegations: Array<{ id: string; status: string }>; errors: unknown[] }

    expect(cancelled.errors).toEqual([])
    expect(cancelled.delegations.map((d) => d.id)).toEqual([
      l2b.delegationId,
      l2a.delegationId,
      l1.delegationId,
    ])
    for (const d of cancelled.delegations) {
      expect(d.status).toBe('cancelled')
    }

    await new Promise((r) => setTimeout(r, 30))
    expect(closeOrder).toEqual([l2b.delegationId, l2a.delegationId, l1.delegationId])
    expect(fake.spawned.every((s) => s.closed)).toBe(true)

    // Capacity is released after cancellation.
    const next = await delegation.spawn({
      parentSessionId: 'sess-0',
      harness: 'pi',
      name: 'after',
      prompt: 'ok',
    })
    expect(next.status).toBe('running')

    await delegation.dispose()
    await wakeup.dispose()
  })

  it('extracts TurnMetrics across Pi, AGY ACP, Codex app-server, and DSH RPC drivers', async () => {
    const dir = await makeTempDir('noema-metrics-drivers-')

    const piScript = join(dir, 'fake-pi.mjs')
    await writeFile(
      piScript,
      `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'get_state') {
    console.log(JSON.stringify({ id: msg.id, type: 'response', command: 'get_state', success: true, data: { sessionId: 'pi-s1' } }));
  } else if (msg.type === 'prompt') {
    console.log(JSON.stringify({ id: msg.id, type: 'response', command: 'prompt', success: true, data: { disposition: 'started' } }));
    console.log(JSON.stringify({ type: 'agent_start' }));
    console.log(JSON.stringify({ type: 'tool_execution_start', toolName: 'read' }));
    console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', model: 'pi-m', content: 'ok', usage: { input: 12, output: 8, cacheRead: 4, cost: { total: 0.01 } } } }));
    console.log(JSON.stringify({ type: 'agent_settled', aborted: false }));
  }
});
`,
    )

    const acpScript = join(dir, 'fake-acp.mjs')
    await writeFile(
      acpScript,
      `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }));
  } else if (msg.method === 'session/new') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-s1' } }));
  } else if (msg.method === 'session/prompt') {
    console.log(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'search' } } }));
    console.log(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', title: 'search done' } } }));
    console.log(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'acp-ok' } } } }));
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', model: 'agy-m', usage: { inputTokens: 30, outputTokens: 15, costUsd: 0.02 } } }));
  } else if (msg.method === 'session/close') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
  }
});
`,
    )

    const codexScript = join(dir, 'fake-codex.mjs')
    await writeFile(
      codexScript,
      `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
  } else if (msg.method === 'thread/start') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'th-1' } } }));
  } else if (msg.method === 'turn/start') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 't-1', status: 'inProgress' } } }));
    console.log(JSON.stringify({ jsonrpc: '2.0', method: 'item/completed', params: { threadId: 'th-1', turnId: 't-1', item: { type: 'commandExecution' } } }));
    console.log(JSON.stringify({ jsonrpc: '2.0', method: 'item/completed', params: { threadId: 'th-1', turnId: 't-1', item: { type: 'agentMessage', text: 'codex-ok' } } }));
    console.log(JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'th-1', turn: { id: 't-1', status: 'completed', model: 'codex-m', usage: { input_tokens: 40, output_tokens: 18, cached_input_tokens: 6 } } } }));
  }
});
`,
    )

    const dshScript = join(dir, 'fake-dsh.mjs')
    await writeFile(
      dshScript,
      `
import readline from 'node:readline';
console.log(JSON.stringify({ type: 'ready', sessionId: 'dsh-s1' }));
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'prompt') {
    console.log(JSON.stringify({ id: msg.id, type: 'response', command: 'prompt', success: true, data: { disposition: 'started' } }));
    console.log(JSON.stringify({ type: 'turn_settled', sessionId: 'dsh-s1', ok: true, aborted: false, text: 'dsh-ok', metrics: { durationMs: 55, inputTokens: 70, outputTokens: 22, toolCallCount: 3, model: 'dsh-m' } }));
  } else if (msg.type === 'close') {
    console.log(JSON.stringify({ id: msg.id, type: 'response', command: 'close', success: true }));
    process.exit(0);
  }
});
`,
    )

    const runDriver = async (driver: DelegationDriver) => {
      let resolveSettled: ((res: DelegationTurnResult) => void) | undefined
      const done = new Promise<DelegationTurnResult>((resolve) => {
        resolveSettled = resolve
      })
      const handle = await driver.spawn({
        delegationId: `test-${driver.harness}`,
        cwd: dir,
        onSessionId() {},
        onTurnSettled(res) {
          resolveSettled?.(res)
        },
        onExit() {},
      })
      try {
        await handle.send('hi', 'prompt')
        return await done
      } finally {
        await handle.close()
      }
    }

    const piRes = await runDriver(new PiRpcDriver({ command: [process.execPath, piScript] }))
    expect(piRes.metrics).toMatchObject({
      inputTokens: 12,
      outputTokens: 8,
      cacheTokens: 4,
      costUsd: 0.01,
      toolCallCount: 1,
      model: 'pi-m',
    })
    expect(piRes.metrics?.durationMs).toBeGreaterThanOrEqual(0)

    const acpRes = await runDriver(new AgyAcpDriver({ command: [process.execPath, acpScript] }))
    expect(acpRes.metrics).toMatchObject({
      inputTokens: 30,
      outputTokens: 15,
      costUsd: 0.02,
      toolCallCount: 1,
      model: 'agy-m',
    })
    expect(acpRes.metrics?.cacheTokens).toBeUndefined()

    const codexRes = await runDriver(
      new CodexAppServerDriver({ command: [process.execPath, codexScript] }),
    )
    expect(codexRes.metrics).toMatchObject({
      inputTokens: 40,
      outputTokens: 18,
      cacheTokens: 6,
      toolCallCount: 1,
      model: 'codex-m',
    })
    expect(codexRes.metrics?.costUsd).toBeUndefined()

    const dshRes = await runDriver(new DshRpcDriver({ command: [process.execPath, dshScript] }))
    expect(dshRes.metrics).toEqual({
      durationMs: 55,
      inputTokens: 70,
      outputTokens: 22,
      toolCallCount: 3,
      model: 'dsh-m',
    })
  })
})
