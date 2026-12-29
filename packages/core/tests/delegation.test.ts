import { access, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  ChildProcessScriptRunner,
  ChildProcessStreamFactory,
  CustomCliDriver,
  createDelegationToolSpecs,
  DelegationService,
  type DispatchMetadata,
  InMemoryWakeupRepository,
  JsonFileWakeupRepository,
  LfLineSplitter,
  LocalFileSystemPort,
  PiRpcDriver,
  type RuleTarget,
  type SessionDispatcher,
  WakeupService,
} from '../src/index.js'

interface RecordedDispatch {
  kind: 'inject' | 'followup' | 'steer'
  target: RuleTarget
  text: string
  meta: DispatchMetadata
}

function createFakeDispatcher(): {
  dispatcher: SessionDispatcher
  dispatches: RecordedDispatch[]
} {
  const dispatches: RecordedDispatch[] = []
  const dispatcher: SessionDispatcher = {
    async inject(target, text, meta) {
      dispatches.push({ kind: 'inject', target, text, meta })
      return { delivered: true, sessionId: target.kind === 'session' ? target.sessionId : 'new' }
    },
    async wakeup(target, mode, text, meta) {
      dispatches.push({ kind: mode, target, text, meta })
      return { sessionId: target.kind === 'session' ? target.sessionId : 'new' }
    },
  }
  return { dispatcher, dispatches }
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`)
}

const FAKE_PI_RPC_SCRIPT = `
import { StringDecoder } from 'node:string_decoder';

const argv = process.argv.slice(2);
const sessionIdx = argv.indexOf('--session');
const sessionId = sessionIdx !== -1 && argv[sessionIdx + 1] ? argv[sessionIdx + 1] : 'pi-sess-' + process.pid;
let turnCount = 0;
let activeTimer = null;
const decoder = new StringDecoder('utf8');
let buf = '';

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

function handleLine(line) {
  const cmd = JSON.parse(line);
  if (cmd.type === 'get_state') {
    send({ id: cmd.id, type: 'response', command: 'get_state', success: true, data: { sessionId, isStreaming: false } });
    return;
  }
  if (cmd.type === 'abort') {
    if (activeTimer) {
      clearTimeout(activeTimer);
      activeTimer = null;
      send({ type: 'agent_settled', aborted: true });
    }
    send({ id: cmd.id, type: 'response', command: 'abort', success: true });
    return;
  }
  if (cmd.type === 'prompt' || cmd.type === 'follow_up' || cmd.type === 'steer') {
    const disposition = cmd.type === 'prompt' ? 'started' : 'queued';
    send({ id: cmd.id, type: 'response', command: cmd.type, success: true, data: { disposition } });
    turnCount += 1;
    const msg = String(cmd.message ?? '');
    const delayMatch = msg.match(/delay:(\\d+)/);
    const delayMs = delayMatch ? Number(delayMatch[1]) : 15;
    send({ type: 'agent_start' });
    activeTimer = setTimeout(() => {
      activeTimer = null;
      const reply = msg.startsWith('BIG:')
        ? 'X'.repeat(Number(msg.slice(4)))
        : 'PI_REPLY[' + sessionId + '#t' + turnCount + ']: ' + msg;
      send({
        type: 'message_end',
        message: { role: 'assistant', content: [{ type: 'text', text: reply }] },
      });
      send({ type: 'agent_settled', aborted: false });
    }, delayMs);
    return;
  }
  send({ id: cmd.id, type: 'response', command: cmd.type, success: false, error: 'Unsupported command' });
}

process.stdin.on('data', (chunk) => {
  buf += decoder.write(chunk);
  let idx = buf.indexOf('\\n');
  while (idx !== -1) {
    const line = buf.slice(0, idx).replace(/\\r$/, '');
    buf = buf.slice(idx + 1);
    if (line.length > 0) handleLine(line);
    idx = buf.indexOf('\\n');
  }
});
process.stdin.on('end', () => process.exit(0));
`

const FAKE_CUSTOM_JSONL_SCRIPT = `
import { StringDecoder } from 'node:string_decoder';
const decoder = new StringDecoder('utf8');
let buf = '';
let count = 0;
const sid = process.env.NOEMA_DELEGATION_RESUME_SESSION_ID || ('custom-sess-' + process.pid);
process.stdout.write(JSON.stringify({ type: 'session', sessionId: sid }) + '\\n');
process.stdin.on('data', (chunk) => {
  buf += decoder.write(chunk);
  let idx = buf.indexOf('\\n');
  while (idx !== -1) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (line) {
      const msg = JSON.parse(line);
      if (msg.type === 'close') process.exit(0);
      if (msg.type === 'prompt') {
        count += 1;
        process.stdout.write(JSON.stringify({ type: 'result', ok: true, text: 'CUSTOM#' + count + ':' + msg.message + '@' + sid }) + '\\n');
      }
    }
    idx = buf.indexOf('\\n');
  }
});
`

const FAKE_CUSTOM_ONESHOT_SCRIPT = `
const argPrompt = process.argv[2] ?? '';
const argSid = process.argv[3] || 'oneshot-sess-1';
process.stdout.write(JSON.stringify({
  sessionId: argSid,
  ok: true,
  text: 'ONESHOT[' + argSid + ']: ' + argPrompt,
}));
`

describe('domain/LfLineSplitter', () => {
  it('splits strictly on LF and preserves U+2028 / U+2029 inside JSON strings', () => {
    const lines: string[] = []
    const splitter = new LfLineSplitter((line) => lines.push(line))

    const payload = `{"text":"hello\u2028world\u2029中文"}\r\n{"second":2}\n`
    const bytes = Buffer.from(payload, 'utf8')
    // Split mid-UTF-8 multibyte sequence to verify StringDecoder handling.
    splitter.push(bytes.subarray(0, 12))
    splitter.push(bytes.subarray(12, 26))
    splitter.push(bytes.subarray(26))
    splitter.flush()

    expect(lines).toHaveLength(2)
    expect(JSON.parse(lines[0] ?? '')).toEqual({ text: 'hello\u2028world\u2029中文' })
    expect(JSON.parse(lines[1] ?? '')).toEqual({ second: 2 })
  })
})

describe('services/DelegationService + PiRpcDriver + CustomCliDriver', () => {
  let workDir: string
  let fakePiPath: string
  let fakeJsonlPath: string
  let fakeOneshotPath: string

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), 'noema-delegation-test-'))
    fakePiPath = join(workDir, 'fake-pi-rpc.mjs')
    fakeJsonlPath = join(workDir, 'fake-custom-jsonl.mjs')
    fakeOneshotPath = join(workDir, 'fake-custom-oneshot.mjs')
    await writeFile(fakePiPath, FAKE_PI_RPC_SCRIPT, 'utf8')
    await writeFile(fakeJsonlPath, FAKE_CUSTOM_JSONL_SCRIPT, 'utf8')
    await writeFile(fakeOneshotPath, FAKE_CUSTOM_ONESHOT_SCRIPT, 'utf8')
  })

  afterEach(async () => {
    await rm(workDir, { recursive: true, force: true })
  })

  it('supports multi-turn Pi RPC delegation via delegate_* tools, builtin notify rule, output spill, and close cleanup', async () => {
    const repo = new InMemoryWakeupRepository()
    const fsPort = new LocalFileSystemPort(join(workDir, 'scripts'))
    const { dispatcher, dispatches } = createFakeDispatcher()
    const wakeup = new WakeupService({
      repository: repo,
      runner: new ChildProcessScriptRunner(),
      streamFactory: new ChildProcessStreamFactory(),
      dispatcher,
      fs: fsPort,
    })
    const delegation = new DelegationService({
      repository: repo,
      wakeupService: wakeup,
      fs: fsPort,
      drivers: [
        new PiRpcDriver({ command: [process.execPath, fakePiPath] }),
        new CustomCliDriver(),
      ],
      config: { defaultCwd: workDir, maxPreviewChars: 64 },
    })
    await wakeup.start()
    await delegation.start()

    try {
      const tools = new Map(createDelegationToolSpecs(delegation).map((t) => [t.name, t]))
      const spawnTool = tools.get('delegate_spawn')
      const sendTool = tools.get('delegate_send')
      const manageTool = tools.get('delegate_manage')
      if (!spawnTool || !sendTool || !manageTool) {
        throw new Error('Expected all three delegate_* tools to be registered')
      }

      // Turn 1
      const spawned = (await spawnTool.execute(
        { harness: 'pi', name: 'reviewer', prompt: 'Inspect module A' },
        { sessionId: 'sess-parent' },
      )) as { delegationId: string; notifyRuleId: string; remoteSessionId: string }

      expect(spawned.remoteSessionId).toMatch(/^pi-sess-/)
      await waitFor(() => dispatches.length === 1)
      expect(dispatches[0]?.kind).toBe('followup')
      expect(dispatches[0]?.text).toContain('PI_REPLY')
      expect(dispatches[0]?.text).toContain('Inspect module A')

      // Simulate parent completing its turn so the reentry lock releases before turn 2.
      await wakeup.onSessionTurnEnd('sess-parent')

      // Dry-run test on the auto-created builtin notification rule
      const dryRun = await wakeup.testRule(spawned.notifyRuleId, {
        incomingEvents: [
          {
            source: `delegation:${spawned.delegationId}`,
            type: 'turn_settled',
            payload: {
              delegationId: spawned.delegationId,
              harness: 'pi',
              status: 'idle',
              turnIndex: 1,
              ok: true,
              outputPreview: 'dry-run preview',
            },
          },
        ],
      })
      expect(dryRun.ok).toBe(true)
      expect(dryRun.decision?.action).toBe('followup')

      // Turn 2 with large output to exercise output file spill + read_output
      await sendTool.execute(
        { delegationId: spawned.delegationId, message: 'BIG:200' },
        { sessionId: 'sess-parent' },
      )
      await waitFor(() => dispatches.length === 2)
      expect(dispatches[1]?.text).toContain('fullOutputPath:')

      const full = (await manageTool.execute(
        { action: 'read_output', delegationId: spawned.delegationId, turnIndex: 2 },
        { sessionId: 'sess-parent' },
      )) as { fromFile: boolean; content: string }
      expect(full.fromFile).toBe(true)
      expect(full.content).toBe('X'.repeat(200))

      // Close delegation and confirm dedicated notification rule becomes completed
      const closed = (await manageTool.execute(
        { action: 'close', delegationId: spawned.delegationId },
        { sessionId: 'sess-parent' },
      )) as { delegation: { status: string } }
      expect(closed.delegation.status).toBe('closed')
      expect(wakeup.getRule(spawned.notifyRuleId)?.status).toBe('completed')
    } finally {
      await delegation.dispose()
      await wakeup.dispose()
    }
  })

  it('enforces attention inversion under notify="manual" and aggregates fan-out under notify="on_group_settled"', async () => {
    const repo = new InMemoryWakeupRepository()
    const fsPort = new LocalFileSystemPort(join(workDir, 'scripts'))
    const { dispatcher, dispatches } = createFakeDispatcher()
    const wakeup = new WakeupService({
      repository: repo,
      runner: new ChildProcessScriptRunner(),
      streamFactory: new ChildProcessStreamFactory(),
      dispatcher,
      fs: fsPort,
    })
    const delegation = new DelegationService({
      repository: repo,
      wakeupService: wakeup,
      fs: fsPort,
      drivers: [
        new PiRpcDriver({ command: [process.execPath, fakePiPath] }),
        new CustomCliDriver(),
      ],
      config: { defaultCwd: workDir },
    })
    await wakeup.start()
    await delegation.start()

    try {
      // 1. Manual notify must emit zero wakeups when no rule is registered.
      const manualTask = await delegation.spawn({
        parentSessionId: 'sess-parent',
        harness: 'custom',
        customCommand: [process.execPath, fakeJsonlPath],
        prompt: 'silent task',
        notify: 'manual',
      })
      await waitFor(() => delegation.getDelegation(manualTask.delegationId)?.status === 'idle')
      expect(dispatches).toHaveLength(0)

      // 2. Group fan-out: spawn fast task + slower task in the same group.
      const groupId = 'audit-batch-1'
      const t1 = await delegation.spawn({
        parentSessionId: 'sess-parent',
        harness: 'pi',
        name: 'fast-worker',
        groupId,
        prompt: 'delay:15 first-job',
        notify: 'on_group_settled',
      })
      const t2 = await delegation.spawn({
        parentSessionId: 'sess-parent',
        harness: 'pi',
        name: 'slow-worker',
        groupId,
        prompt: 'delay:120 second-job',
        notify: 'on_group_settled',
      })

      // Wait for first worker to settle while second is still running -> staged only, 0 wakeups.
      await waitFor(() => delegation.getDelegation(t1.delegationId)?.status === 'idle')
      expect(dispatches).toHaveLength(0)

      // Once second worker settles -> single aggregated followup containing both results!
      await waitFor(() => dispatches.length === 1)
      expect(dispatches[0]?.kind).toBe('followup')
      expect(dispatches[0]?.text).toContain('first-job')
      expect(dispatches[0]?.text).toContain('second-job')
      expect(delegation.getDelegation(t2.delegationId)?.status).toBe('idle')
    } finally {
      await delegation.dispose()
      await wakeup.dispose()
    }
  })

  it('persists delegations across restart, marks interrupted runs failed, and cold-resumes idle delegations on next send', async () => {
    const stateFile = join(workDir, 'state.json')
    const fsPort = new LocalFileSystemPort(join(workDir, 'scripts'))

    // Session 1: spawn an idle custom jsonl task (persists remoteSessionId) + a slow running pi task
    const repo1 = await JsonFileWakeupRepository.open(stateFile)
    const { dispatcher: disp1 } = createFakeDispatcher()
    const wakeup1 = new WakeupService({
      repository: repo1,
      runner: new ChildProcessScriptRunner(),
      streamFactory: new ChildProcessStreamFactory(),
      dispatcher: disp1,
      fs: fsPort,
    })
    const del1 = new DelegationService({
      repository: repo1,
      wakeupService: wakeup1,
      fs: fsPort,
      drivers: [
        new PiRpcDriver({ command: [process.execPath, fakePiPath] }),
        new CustomCliDriver(),
      ],
      config: { defaultCwd: workDir },
    })
    await wakeup1.start()
    await del1.start()

    const idleTask = await del1.spawn({
      parentSessionId: 'sess-parent',
      harness: 'custom',
      customCommand: [process.execPath, fakeJsonlPath],
      prompt: 'turn-1-before-restart',
      notify: 'on_turn',
    })
    await waitFor(() => del1.getDelegation(idleTask.delegationId)?.status === 'idle')
    const savedRemoteId = del1.getDelegation(idleTask.delegationId)?.remoteSessionId
    expect(savedRemoteId).toMatch(/^custom-sess-/)

    const inFlightTask = await del1.spawn({
      parentSessionId: 'sess-parent',
      harness: 'pi',
      prompt: 'delay:5000 interrupted-job',
      notify: 'on_turn',
    })
    expect(del1.getDelegation(inFlightTask.delegationId)?.status).toBe('running')

    // Simulate host restart
    await del1.dispose()
    await wakeup1.dispose()

    // Session 2: reopen repository and start services
    const repo2 = await JsonFileWakeupRepository.open(stateFile)
    const { dispatcher: disp2, dispatches: dispatches2 } = createFakeDispatcher()
    const wakeup2 = new WakeupService({
      repository: repo2,
      runner: new ChildProcessScriptRunner(),
      streamFactory: new ChildProcessStreamFactory(),
      dispatcher: disp2,
      fs: fsPort,
    })
    const del2 = new DelegationService({
      repository: repo2,
      wakeupService: wakeup2,
      fs: fsPort,
      drivers: [
        new PiRpcDriver({ command: [process.execPath, fakePiPath] }),
        new CustomCliDriver(),
      ],
      config: { defaultCwd: workDir },
    })

    try {
      await wakeup2.start()
      await del2.start()

      // Interrupted running task is reconciled to failed and notifies parent via rule.
      expect(del2.getDelegation(inFlightTask.delegationId)?.status).toBe('failed')
      await waitFor(() => dispatches2.some((d) => d.text.includes('Host restarted')))

      // Idle task remains idle and cold-resumes with the persisted remoteSessionId on next send!
      expect(del2.getDelegation(idleTask.delegationId)?.status).toBe('idle')
      const sendRes = await del2.send({
        delegationId: idleTask.delegationId,
        message: 'turn-2-after-restart',
      })
      expect(sendRes.resumed).toBe(true)
      expect(sendRes.turnIndex).toBe(2)

      await waitFor(() =>
        dispatches2.some((d) => d.text.includes(`turn-2-after-restart@${savedRemoteId}`)),
      )
    } finally {
      await del2.dispose()
      await wakeup2.dispose()
    }
  })

  it('supports CustomCliDriver oneshot template mode across multiple turns', async () => {
    const repo = new InMemoryWakeupRepository()
    const fsPort = new LocalFileSystemPort(join(workDir, 'scripts'))
    const { dispatcher, dispatches } = createFakeDispatcher()
    const wakeup = new WakeupService({
      repository: repo,
      runner: new ChildProcessScriptRunner(),
      streamFactory: new ChildProcessStreamFactory(),
      dispatcher,
      fs: fsPort,
    })
    const delegation = new DelegationService({
      repository: repo,
      wakeupService: wakeup,
      fs: fsPort,
      drivers: [new CustomCliDriver()],
      config: { defaultCwd: workDir },
    })
    await wakeup.start()
    await delegation.start()

    try {
      const spawned = await delegation.spawn({
        parentSessionId: 'sess-parent',
        harness: 'custom',
        customProtocol: 'oneshot',
        customCommand: [process.execPath, fakeOneshotPath, '{{prompt}}', '{{sessionId}}'],
        prompt: 'first oneshot',
        notify: 'on_turn',
      })

      await waitFor(() => dispatches.length === 1)
      expect(dispatches[0]?.text).toContain('ONESHOT[oneshot-sess-1]: first oneshot')
      await wakeup.onSessionTurnEnd('sess-parent')

      await delegation.send({ delegationId: spawned.delegationId, message: 'second oneshot' })
      await waitFor(() => dispatches.length === 2)
      expect(dispatches[1]?.text).toContain('ONESHOT[oneshot-sess-1]: second oneshot')
    } finally {
      await delegation.dispose()
      await wakeup.dispose()
    }
  })

  it('supports slim list summaries, session scoping, read_output pagination, slim receipts, batch close, and prune with disk cleanup', async () => {
    let nowMs = Date.parse('2026-12-17T10:00:00.000Z')
    const repo = new InMemoryWakeupRepository()
    const fsPort = new LocalFileSystemPort(join(workDir, 'scripts'))
    const { dispatcher } = createFakeDispatcher()
    const wakeup = new WakeupService({
      repository: repo,
      runner: new ChildProcessScriptRunner(),
      streamFactory: new ChildProcessStreamFactory(),
      dispatcher,
      fs: fsPort,
    })
    const delegation = new DelegationService({
      repository: repo,
      wakeupService: wakeup,
      fs: fsPort,
      drivers: [new PiRpcDriver({ command: [process.execPath, fakePiPath] })],
      config: { defaultCwd: workDir, maxPreviewChars: 64 },
      clock: { now: () => nowMs },
    })
    await wakeup.start()
    await delegation.start()

    try {
      const tools = new Map(createDelegationToolSpecs(delegation).map((t) => [t.name, t]))
      const spawnTool = tools.get('delegate_spawn')
      const manageTool = tools.get('delegate_manage')
      if (!spawnTool || !manageTool) throw new Error('Expected delegate tools')

      const d1 = (await spawnTool.execute(
        { harness: 'pi', name: 'w1', groupId: 'grp-a', prompt: 'BIG:120', notify: 'manual' },
        { sessionId: 'sess-1' },
      )) as { delegationId: string }
      const d2 = (await spawnTool.execute(
        { harness: 'pi', name: 'w2', groupId: 'grp-a', prompt: 'delay:15 job-2', notify: 'manual' },
        { sessionId: 'sess-1' },
      )) as { delegationId: string }
      const dOther = (await spawnTool.execute(
        {
          harness: 'pi',
          name: 'other',
          groupId: 'grp-a',
          prompt: 'other-session',
          notify: 'manual',
        },
        { sessionId: 'sess-2' },
      )) as { delegationId: string }

      // Wait for all to settle via delegate_manage(wait)
      const waited = (await manageTool.execute(
        { action: 'wait', groupId: 'grp-a', waitFor: 'all', timeoutMs: 5_000 },
        { sessionId: 'sess-1' },
      )) as { settled: boolean; timedOut: boolean; delegations: Array<Record<string, unknown>> }
      expect(waited.settled).toBe(true)
      expect(waited.timedOut).toBe(false)
      expect(waited.delegations).toHaveLength(2)
      expect(waited.delegations[0]).not.toHaveProperty('turns')
      await waitFor(() => delegation.getDelegation(dOther.delegationId)?.status === 'idle')

      // List default: session-scoped, slim summaries (no turns[]), excludes closed
      const listed = (await manageTool.execute({ action: 'list' }, { sessionId: 'sess-1' })) as {
        delegations: Array<Record<string, unknown>>
        totalCount: number
        truncated?: boolean
      }
      expect(listed.totalCount).toBe(2)
      expect(listed.truncated).toBeUndefined()
      expect(listed.delegations.map((d) => d.id).sort()).toEqual(
        [d1.delegationId, d2.delegationId].sort(),
      )
      for (const item of listed.delegations) {
        expect(item).not.toHaveProperty('turns')
        expect(item.turnCount).toBe(1)
        expect(item.lastTurnOk).toBe(true)
      }

      // List with limit & allSessions
      const limited = (await manageTool.execute(
        { action: 'list', allSessions: true, limit: 2 },
        { sessionId: 'sess-1' },
      )) as {
        delegations: Array<Record<string, unknown>>
        totalCount: number
        truncated?: boolean
      }
      expect(limited.totalCount).toBe(3)
      expect(limited.delegations).toHaveLength(2)
      expect(limited.truncated).toBe(true)

      // Paginated read_output on spilled file (offset, maxChars, tail)
      const page1 = (await manageTool.execute(
        { action: 'read_output', delegationId: d1.delegationId, offset: 0, maxChars: 50 },
        { sessionId: 'sess-1' },
      )) as {
        content: string
        fromFile: boolean
        outputFilePath?: string
        totalChars: number
        offset: number
        returnedChars: number
        truncated: boolean
        hasMore: boolean
      }
      expect(page1.fromFile).toBe(true)
      expect(page1.totalChars).toBe(120)
      expect(page1.offset).toBe(0)
      expect(page1.returnedChars).toBe(50)
      expect(page1.truncated).toBe(true)
      expect(page1.hasMore).toBe(true)
      expect(page1.content).toBe('X'.repeat(50))
      const spilledPath = page1.outputFilePath as string

      const pageLast = (await manageTool.execute(
        { action: 'read_output', delegationId: d1.delegationId, offset: 100, maxChars: 50 },
        { sessionId: 'sess-1' },
      )) as { offset: number; returnedChars: number; truncated: boolean; hasMore: boolean }
      expect(pageLast.offset).toBe(100)
      expect(pageLast.returnedChars).toBe(20)
      expect(pageLast.truncated).toBe(true)
      expect(pageLast.hasMore).toBe(false)

      const tailed = (await manageTool.execute(
        { action: 'read_output', delegationId: d1.delegationId, tail: true, maxChars: 30 },
        { sessionId: 'sess-1' },
      )) as {
        offset: number
        returnedChars: number
        truncated: boolean
        hasMore: boolean
        content: string
      }
      expect(tailed.offset).toBe(90)
      expect(tailed.returnedChars).toBe(30)
      expect(tailed.truncated).toBe(true)
      expect(tailed.hasMore).toBe(false)
      expect(tailed.content).toBe('X'.repeat(30))

      // Slim receipt on abort
      const aborted = (await manageTool.execute(
        { action: 'abort', delegationId: d2.delegationId },
        { sessionId: 'sess-1' },
      )) as { delegation: Record<string, unknown> }
      expect(aborted.delegation.id).toBe(d2.delegationId)
      expect(aborted.delegation).not.toHaveProperty('turns')
      expect(aborted.delegation.turnCount).toBe(1)

      // Batch close by groupId (scoped to sess-1; must NOT close sess-2's dOther)
      const batchClosed = (await manageTool.execute(
        { action: 'close', groupId: 'grp-a' },
        { sessionId: 'sess-1' },
      )) as { delegations: Array<Record<string, unknown>>; errors: unknown[] }
      expect(batchClosed.errors).toHaveLength(0)
      expect(batchClosed.delegations).toHaveLength(2)
      for (const receipt of batchClosed.delegations) {
        expect(receipt.status).toBe('closed')
        expect(receipt).not.toHaveProperty('turns')
      }
      expect(delegation.getDelegation(dOther.delegationId)?.status).toBe('idle')

      // Closed delegations hidden by default, shown with includeClosed: true
      const hiddenClosed = (await manageTool.execute(
        { action: 'list' },
        { sessionId: 'sess-1' },
      )) as { delegations: unknown[]; totalCount: number }
      expect(hiddenClosed.totalCount).toBe(0)
      const shownClosed = (await manageTool.execute(
        { action: 'list', includeClosed: true },
        { sessionId: 'sess-1' },
      )) as { delegations: unknown[]; totalCount: number }
      expect(shownClosed.totalCount).toBe(2)

      // Batch cancel by delegationIds including one nonexistent ID
      const batchCancelled = (await manageTool.execute(
        { action: 'cancel', delegationIds: [dOther.delegationId, 'del-missing'] },
        { sessionId: 'sess-2' },
      )) as {
        delegations: Array<Record<string, unknown>>
        errors: Array<{ delegationId: string; error: string }>
      }
      expect(batchCancelled.delegations).toHaveLength(1)
      expect(batchCancelled.delegations[0]?.status).toBe('cancelled')
      expect(batchCancelled.errors).toHaveLength(1)
      expect(batchCancelled.errors[0]?.delegationId).toBe('del-missing')

      // Advance clock and test olderThanMs filter + spilled file disk cleanup in prune
      nowMs += 60_000
      const prunedTooOld = (await manageTool.execute(
        { action: 'prune', olderThanMs: 120_000 },
        { sessionId: 'sess-1' },
      )) as { prunedCount: number }
      expect(prunedTooOld.prunedCount).toBe(0)

      const pruned = (await manageTool.execute(
        { action: 'prune', olderThanMs: 30_000 },
        { sessionId: 'sess-1' },
      )) as { prunedIds: string[]; prunedCount: number; removedOutputFiles: number }
      expect(pruned.prunedCount).toBe(2)
      expect(pruned.prunedIds.sort()).toEqual([d1.delegationId, d2.delegationId].sort())
      expect(pruned.removedOutputFiles).toBe(1)
      expect(delegation.getDelegation(d1.delegationId)).toBeUndefined()
      await expect(access(spilledPath)).rejects.toThrow()
      // Other session's cancelled delegation remains until pruned with allSessions
      expect(delegation.getDelegation(dOther.delegationId)).toBeDefined()
    } finally {
      await delegation.dispose()
      await wakeup.dispose()
    }
  })
})
