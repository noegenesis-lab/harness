import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  AgyAcpDriver,
  ChildProcessScriptRunner,
  ChildProcessStreamFactory,
  CustomCliDriver,
  createDelegationToolSpecs,
  type DelegationDriver,
  type DelegationDriverSpawnRequest,
  DelegationService,
  type DelegationSessionHandle,
  type DispatchMetadata,
  InMemoryWakeupRepository,
  JsonFileWakeupRepository,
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

// Emits `response` and `agent_settled` in the exact same stdout chunk to exercise the
// PiRpcDriver `running = true` inversion race, and records command types seen.
const FAST_COALESCED_PI_SCRIPT = `
import { StringDecoder } from 'node:string_decoder';
const decoder = new StringDecoder('utf8');
let buf = '';
process.stdin.on('data', (chunk) => {
  buf += decoder.write(chunk);
  let idx = buf.indexOf('\\n');
  while (idx !== -1) {
    const line = buf.slice(0, idx).replace(/\\r$/, '');
    buf = buf.slice(idx + 1);
    if (line) {
      const cmd = JSON.parse(line);
      if (cmd.type === 'get_state') {
        process.stdout.write(JSON.stringify({ id: cmd.id, type: 'response', command: 'get_state', success: true, data: { sessionId: 'fast-pi' } }) + '\\n');
      } else {
        // Single atomic write containing response + start + message_end + agent_settled
        const batch = [
          JSON.stringify({ id: cmd.id, type: 'response', command: cmd.type, success: true, data: { disposition: 'started' } }),
          JSON.stringify({ type: 'agent_start' }),
          JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'CMD=' + cmd.type + ':' + cmd.message }] } }),
          JSON.stringify({ type: 'agent_settled', aborted: false }),
        ].join('\\n') + '\\n';
        process.stdout.write(batch);
      }
    }
    idx = buf.indexOf('\\n');
  }
});
`

const QUEUED_ACP_SCRIPT = `
import { StringDecoder } from 'node:string_decoder';
const decoder = new StringDecoder('utf8');
let buf = '';
let sid = 'acp-fifo-1';
function send(o) { process.stdout.write(JSON.stringify(o) + '\\n'); }
process.stdin.on('data', (chunk) => {
  buf += decoder.write(chunk);
  let idx = buf.indexOf('\\n');
  while (idx !== -1) {
    const line = buf.slice(0, idx).replace(/\\r$/, '');
    buf = buf.slice(idx + 1);
    if (line) {
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
      } else if (msg.method === 'session/new') {
        send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: sid } });
      } else if (msg.method === 'session/close') {
        send({ jsonrpc: '2.0', id: msg.id, result: {} });
        process.exit(0);
      } else if (msg.method === 'session/prompt') {
        const text = msg.params.prompt.map((p) => p.text).join('');
        setTimeout(() => {
          send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OUT:' + text } } } });
          send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        }, 60);
      }
    }
    idx = buf.indexOf('\\n');
  }
});
`

describe('delegation hardening regressions', () => {
  let workDir: string
  let fastPiPath: string
  let queuedAcpPath: string

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), 'noema-del-harden-'))
    fastPiPath = join(workDir, 'fast-pi.mjs')
    queuedAcpPath = join(workDir, 'queued-acp.mjs')
    await writeFile(fastPiPath, FAST_COALESCED_PI_SCRIPT, 'utf8')
    await writeFile(queuedAcpPath, QUEUED_ACP_SCRIPT, 'utf8')
  })

  afterEach(async () => {
    await rm(workDir, { recursive: true, force: true })
  })

  it('does not invert PiRpcDriver running flag when response and agent_settled arrive in the same chunk', async () => {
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
      drivers: [new PiRpcDriver({ command: [process.execPath, fastPiPath] })],
      config: { defaultCwd: workDir },
    })
    await wakeup.start()
    await delegation.start()

    try {
      const spawned = await delegation.spawn({
        parentSessionId: 'p1',
        harness: 'pi',
        prompt: 'first',
        notify: 'on_turn',
      })
      await waitFor(() => dispatches.length === 1)
      expect(dispatches[0]?.text).toContain('CMD=prompt:first')
      await wakeup.onSessionTurnEnd('p1')

      // Turn 2 must still use `prompt`, NOT `follow_up`!
      await delegation.send({ delegationId: spawned.delegationId, message: 'second' })
      await waitFor(() => dispatches.length === 2)
      expect(dispatches[1]?.text).toContain('CMD=prompt:second')
    } finally {
      await delegation.dispose()
      await wakeup.dispose()
    }
  })

  it('settles FIFO queued ACP turns in exact order and stays running until the last queued turn settles', async () => {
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
      drivers: [new AgyAcpDriver({ command: [process.execPath, queuedAcpPath] })],
      config: { defaultCwd: workDir },
    })
    await wakeup.start()
    await delegation.start()

    try {
      const spawned = await delegation.spawn({
        parentSessionId: 'p1',
        harness: 'agy',
        prompt: 'turn-one',
        notify: 'manual',
      })
      // Immediately queue turn 2 while turn 1 is still running
      await delegation.send({
        delegationId: spawned.delegationId,
        message: 'turn-two',
        mode: 'followup',
      })

      // Wait for turn 1 to settle; delegation must remain running while turn 2 executes
      await waitFor(
        () => delegation.getDelegation(spawned.delegationId)?.turns[0]?.settledAt !== undefined,
      )
      const mid = delegation.getDelegation(spawned.delegationId)
      expect(mid?.turns[0]?.outputPreview).toBe('OUT:turn-one')
      expect(mid?.turns[1]?.settledAt).toBeUndefined()
      expect(mid?.status).toBe('running')

      // Wait for turn 2 to settle; delegation transitions to idle with both outputs intact
      await waitFor(() => delegation.getDelegation(spawned.delegationId)?.status === 'idle')
      const done = delegation.getDelegation(spawned.delegationId)
      expect(done?.turns[0]?.outputPreview).toBe('OUT:turn-one')
      expect(done?.turns[1]?.outputPreview).toBe('OUT:turn-two')
    } finally {
      await delegation.dispose()
      await wakeup.dispose()
    }
  })

  it('isolates on_group_settled rules and summaries across distinct parent sessions sharing a groupId', async () => {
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

    // Controllable mock driver so we can settle session A while session B is still running.
    const callbacks = new Map<string, DelegationDriverSpawnRequest>()
    const mockDriver: DelegationDriver = {
      harness: 'pi',
      async spawn(req): Promise<DelegationSessionHandle> {
        callbacks.set(req.delegationId, req)
        return {
          remoteSessionId: `mock-${req.delegationId}`,
          async send() {},
          async abort() {},
          async close() {},
        }
      },
    }

    const delegation = new DelegationService({
      repository: repo,
      wakeupService: wakeup,
      fs: fsPort,
      drivers: [mockDriver],
      config: { defaultCwd: workDir },
    })
    await wakeup.start()
    await delegation.start()

    try {
      const a = await delegation.spawn({
        parentSessionId: 'session-A',
        harness: 'pi',
        groupId: 'shared-audit',
        prompt: 'job-A',
        notify: 'on_group_settled',
      })
      const b = await delegation.spawn({
        parentSessionId: 'session-B',
        harness: 'pi',
        groupId: 'shared-audit',
        prompt: 'job-B',
        notify: 'on_group_settled',
      })

      expect(a.notifyRuleId).not.toBe(b.notifyRuleId)

      // Settle session A's job while session B's job is STILL running:
      // Session A must wake up immediately (its own group is done) and Session B must NOT wake!
      callbacks.get(a.delegationId)?.onTurnSettled({ ok: true, text: 'result-A' })
      await waitFor(() => dispatches.length === 1)

      expect(dispatches[0]?.target).toEqual({ kind: 'session', sessionId: 'session-A' })
      expect(dispatches[0]?.text).toContain('result-A')
      expect(dispatches[0]?.text).not.toContain('result-B')

      // Now settle session B -> wakes session B only
      callbacks.get(b.delegationId)?.onTurnSettled({ ok: true, text: 'result-B' })
      await waitFor(() => dispatches.length === 2)
      expect(dispatches[1]?.target).toEqual({ kind: 'session', sessionId: 'session-B' })
      expect(dispatches[1]?.text).toContain('result-B')
    } finally {
      await delegation.dispose()
      await wakeup.dispose()
    }
  })

  it('closes handles spawned while DelegationService.dispose() is in flight (no orphan leaks)', async () => {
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

    let closedCount = 0
    let releaseSpawn: (() => void) | undefined
    const slowDriver: DelegationDriver = {
      harness: 'pi',
      async spawn(): Promise<DelegationSessionHandle> {
        await new Promise<void>((resolve) => {
          releaseSpawn = resolve
        })
        return {
          remoteSessionId: 'orphan-check',
          async send() {},
          async abort() {},
          async close() {
            closedCount += 1
          },
        }
      },
    }

    const delegation = new DelegationService({
      repository: repo,
      wakeupService: wakeup,
      fs: fsPort,
      drivers: [slowDriver],
      config: { defaultCwd: workDir },
    })
    await wakeup.start()
    await delegation.start()

    const spawnPromise = delegation.spawn({
      parentSessionId: 'p1',
      harness: 'pi',
      prompt: 'in-flight',
      notify: 'manual',
    })
    await waitFor(() => releaseSpawn !== undefined)

    await delegation.dispose()
    releaseSpawn?.()

    await expect(spawnPromise).rejects.toThrow('disposed')
    expect(closedCount).toBe(1)
    await wakeup.dispose()
  })

  it('persists empty-string extraArgs safely across JsonFileWakeupRepository reload and handles ENOENT oneshot stdin without unhandled EPIPE', async () => {
    const stateFile = join(workDir, 'state.json')
    const fsPort = new LocalFileSystemPort(join(workDir, 'scripts'))
    const repo1 = await JsonFileWakeupRepository.open(stateFile)
    const { dispatcher } = createFakeDispatcher()
    const wakeup = new WakeupService({
      repository: repo1,
      runner: new ChildProcessScriptRunner(),
      streamFactory: new ChildProcessStreamFactory(),
      dispatcher,
      fs: fsPort,
    })
    const delegation = new DelegationService({
      repository: repo1,
      wakeupService: wakeup,
      fs: fsPort,
      drivers: [new CustomCliDriver()],
      config: { defaultCwd: workDir },
    })
    await wakeup.start()
    await delegation.start()

    try {
      const spawned = await delegation.spawn({
        parentSessionId: 'p1',
        harness: 'custom',
        customProtocol: 'oneshot',
        customCommand: ['/nonexistent-noema-binary-xyz'],
        extraArgs: ['--flag', ''],
        prompt: 'trigger stdin write on missing binary',
        notify: 'manual',
      })
      await waitFor(() => delegation.getDelegation(spawned.delegationId)?.status === 'idle')
      const rec = delegation.getDelegation(spawned.delegationId)
      expect(rec?.turns[0]?.ok).toBe(false)
      expect(rec?.extraArgs).toEqual(['--flag', ''])
    } finally {
      await delegation.dispose()
      await wakeup.dispose()
    }

    // Reopen state.json to confirm empty-string extraArgs passes schema validation
    const repo2 = await JsonFileWakeupRepository.open(stateFile)
    expect(repo2.listDelegations()).toHaveLength(1)
    expect(repo2.listDelegations()[0]?.extraArgs).toEqual(['--flag', ''])
  })

  it('supports event-driven wait (immediate settle, group any/all, timeout, and AbortSignal)', async () => {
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

    const callbacks = new Map<string, DelegationDriverSpawnRequest>()
    const mockDriver: DelegationDriver = {
      harness: 'pi',
      async spawn(req): Promise<DelegationSessionHandle> {
        callbacks.set(req.delegationId, req)
        return {
          remoteSessionId: `mock-${req.delegationId}`,
          async send() {},
          async abort() {},
          async close() {},
        }
      },
    }

    const delegation = new DelegationService({
      repository: repo,
      wakeupService: wakeup,
      fs: fsPort,
      drivers: [mockDriver],
      config: { defaultCwd: workDir },
    })
    await wakeup.start()
    await delegation.start()

    try {
      const a = await delegation.spawn({
        parentSessionId: 'p1',
        harness: 'pi',
        groupId: 'wait-grp',
        prompt: 'task-a',
        notify: 'manual',
      })
      const b = await delegation.spawn({
        parentSessionId: 'p1',
        harness: 'pi',
        groupId: 'wait-grp',
        prompt: 'task-b',
        notify: 'manual',
      })

      // 1. Timeout cleanly when nothing settles
      const timedOutRes = await delegation.wait({
        delegationId: a.delegationId,
        timeoutMs: 30,
      })
      expect(timedOutRes.settled).toBe(false)
      expect(timedOutRes.timedOut).toBe(true)

      // 2. AbortSignal cancels wait immediately without waiting for timeoutMs
      const ac = new AbortController()
      const abortStart = Date.now()
      const abortedPromise = delegation.wait({
        delegationId: a.delegationId,
        timeoutMs: 10_000,
        signal: ac.signal,
      })
      queueMicrotask(() => ac.abort())
      const abortedRes = await abortedPromise
      expect(abortedRes.settled).toBe(false)
      expect(abortedRes.timedOut).toBe(false)
      expect(Date.now() - abortStart).toBeLessThan(500)

      // 3. Group waitFor="any" wakes immediately when first task settles
      const anyStart = Date.now()
      const anyPromise = delegation.wait({
        groupId: 'wait-grp',
        parentSessionId: 'p1',
        waitFor: 'any',
        timeoutMs: 10_000,
      })
      queueMicrotask(() => {
        callbacks.get(a.delegationId)?.onTurnSettled({ ok: true, text: 'A done' })
      })
      const anyRes = await anyPromise
      expect(anyRes.settled).toBe(true)
      expect(anyRes.timedOut).toBe(false)
      expect(Date.now() - anyStart).toBeLessThan(500)

      // 4. Group waitFor="all" waits until b also settles (via close or turn settlement)
      const allPromise = delegation.wait({
        groupId: 'wait-grp',
        parentSessionId: 'p1',
        waitFor: 'all',
        timeoutMs: 10_000,
      })
      queueMicrotask(() => {
        callbacks.get(b.delegationId)?.onTurnSettled({ ok: true, text: 'B done' })
      })
      const allRes = await allPromise
      expect(allRes.settled).toBe(true)
      expect(allRes.timedOut).toBe(false)
      expect(allRes.delegations.every((d) => d.status === 'idle')).toBe(true)
    } finally {
      await delegation.dispose()
      await wakeup.dispose()
    }
  })

  it('deduplicates concurrent cold-resume send() launches without suppressing the live handle', async () => {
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

    // Seed an idle persisted delegation with a remoteSessionId (simulating post-restart state)
    await repo.putDelegation({
      id: 'del-cold',
      parentSessionId: 'p1',
      harness: 'pi',
      cwd: workDir,
      status: 'idle',
      remoteSessionId: 'remote-123',
      depth: 1,
      notifyMode: 'manual',
      turns: [
        {
          turnIndex: 1,
          sentAt: '2026-12-17T00:00:00.000Z',
          promptPreview: 'initial',
          settledAt: '2026-12-17T00:00:01.000Z',
          ok: true,
          outputPreview: 'done-1',
        },
      ],
      createdAt: '2026-12-17T00:00:00.000Z',
      updatedAt: '2026-12-17T00:00:01.000Z',
    })

    let spawnCount = 0
    let redundantClosed = 0
    let releaseLaunches!: () => void
    const launchGate = new Promise<void>((resolve) => {
      releaseLaunches = resolve
    })
    const liveSends: string[] = []
    let liveReq: DelegationDriverSpawnRequest | undefined

    const mockDriver: DelegationDriver = {
      harness: 'pi',
      async spawn(req): Promise<DelegationSessionHandle> {
        spawnCount += 1
        const seq = spawnCount
        await launchGate
        if (seq === 1) liveReq = req
        return {
          remoteSessionId: 'remote-123',
          async send(message) {
            if (seq === 1) liveSends.push(message)
          },
          async abort() {},
          async close() {
            if (seq === 2) {
              redundantClosed += 1
              // Simulate late exit callback from redundant handle — must NOT fail live delegation!
              req.onExit(0, null, '')
            }
          },
        }
      },
    }

    const delegation = new DelegationService({
      repository: repo,
      wakeupService: wakeup,
      fs: fsPort,
      drivers: [mockDriver],
      config: { defaultCwd: workDir },
    })
    await wakeup.start()
    await delegation.start()

    try {
      const s1 = delegation.send({ delegationId: 'del-cold', message: 'msg-1' })
      const s2 = delegation.send({ delegationId: 'del-cold', message: 'msg-2' })
      await waitFor(() => spawnCount === 2)
      releaseLaunches()

      const [r1, r2] = await Promise.all([s1, s2])
      expect([r1.resumed, r2.resumed].sort()).toEqual([false, true])
      await waitFor(() => redundantClosed === 1)
      expect(liveSends).toHaveLength(2)
      expect(delegation.getDelegation('del-cold')?.status).toBe('running')

      // Live handle settles cleanly even after redundant handle closed
      liveReq?.onTurnSettled({ ok: true, text: 'cold-resumed-ok' })
      await waitFor(() => delegation.getDelegation('del-cold')?.status === 'idle')
      expect(delegation.getDelegation('del-cold')?.lastError).toBeUndefined()
    } finally {
      await delegation.dispose()
      await wakeup.dispose()
    }
  })

  it('preserves failed status when child exits during send, serializes concurrent sends, guards prune path traversal, and rejects empty selectors', async () => {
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

    const observedOrder: string[] = []
    let releaseFirstSend!: () => void
    const firstSendGate = new Promise<void>((r) => {
      releaseFirstSend = r
    })
    let callCount = 0

    const mockDriver: DelegationDriver = {
      harness: 'pi',
      async spawn(req): Promise<DelegationSessionHandle> {
        return {
          remoteSessionId: `sess-${req.delegationId}`,
          async send(message) {
            callCount += 1
            if (message === 'crash-me') {
              req.onExit(1, null, 'fatal crash')
              throw new Error('process exited')
            }
            if (message === 'slow-1') {
              observedOrder.push('start:slow-1')
              await firstSendGate
              observedOrder.push('end:slow-1')
              return
            }
            observedOrder.push(`send:${message}`)
          },
          async abort() {},
          async close() {},
        }
      },
    }

    const delegation = new DelegationService({
      repository: repo,
      wakeupService: wakeup,
      fs: fsPort,
      drivers: [mockDriver],
      config: { defaultCwd: workDir, outputsDir: join(workDir, 'delegations') },
    })
    await wakeup.start()
    await delegation.start()

    try {
      // 1. Concurrent send() calls serialize in commit order via sendQueue
      const spawned = await delegation.spawn({
        parentSessionId: 'p1',
        harness: 'pi',
        prompt: 'init',
        notify: 'manual',
      })
      const p1 = delegation.send({ delegationId: spawned.delegationId, message: 'slow-1' })
      const p2 = delegation.send({ delegationId: spawned.delegationId, message: 'after-1' })
      await waitFor(() => observedOrder.includes('start:slow-1'))
      expect(observedOrder).toEqual(['send:init', 'start:slow-1'])
      releaseFirstSend()
      await Promise.all([p1, p2])
      expect(observedOrder).toEqual(['send:init', 'start:slow-1', 'end:slow-1', 'send:after-1'])

      // 2. Child crash during send() preserves status='failed' (never overwritten back to 'idle')
      await expect(
        delegation.send({ delegationId: spawned.delegationId, message: 'crash-me' }),
      ).rejects.toThrow('process exited')
      expect(delegation.getDelegation(spawned.delegationId)?.status).toBe('failed')

      // 3. prune() refuses to delete outputFilePath outside outputsDir
      const outsideFile = join(workDir, 'outside-secret.txt')
      await writeFile(outsideFile, 'do-not-delete', 'utf8')
      const nowIso = new Date().toISOString()
      await repo.putDelegation({
        id: 'del-traversal',
        parentSessionId: 'p1',
        harness: 'pi',
        cwd: workDir,
        status: 'closed',
        depth: 1,
        notifyMode: 'manual',
        turns: [
          {
            turnIndex: 1,
            sentAt: nowIso,
            promptPreview: 'p',
            settledAt: nowIso,
            ok: true,
            outputPreview: 'x',
            outputFilePath: outsideFile,
          },
        ],
        createdAt: nowIso,
        updatedAt: nowIso,
      })
      const pruned = await delegation.prune({ delegationIds: ['del-traversal'] })
      expect(pruned.prunedIds).toEqual(['del-traversal'])
      expect(pruned.removedOutputFiles).toBe(0)
      expect(await fsPort.exists(outsideFile)).toBe(true)

      // 4. wait() on nonexistent group returns settled: false (not false positive settled: true)
      const waitMissing = await delegation.wait({ groupId: 'no-such-group', parentSessionId: 'p1' })
      expect(waitMissing).toEqual({ settled: false, timedOut: false, delegations: [] })

      // 5. delegate_manage rejects empty/whitespace delegationId on prune instead of mass-pruning
      const manageTool = createDelegationToolSpecs(delegation).find(
        (t) => t.name === 'delegate_manage',
      )
      await expect(
        manageTool?.execute({ action: 'prune', delegationId: '   ' }, { sessionId: 'p1' }),
      ).rejects.toThrow(/non-empty string/)
      expect(callCount).toBeGreaterThanOrEqual(4)
    } finally {
      await delegation.dispose()
      await wakeup.dispose()
    }
  })
})
