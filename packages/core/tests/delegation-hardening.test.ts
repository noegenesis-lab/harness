import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { RuleTarget } from '../src/domain/types.js'
import { AgyAcpDriver } from '../src/runtime/agy-acp-driver.js'
import { ChildProcessScriptRunner } from '../src/runtime/child-process-runner.js'
import { ChildProcessStreamFactory } from '../src/runtime/child-process-stream.js'
import { CustomCliDriver } from '../src/runtime/custom-cli-driver.js'
import { InMemoryWakeupRepository } from '../src/runtime/in-memory-repo.js'
import { JsonFileWakeupRepository } from '../src/runtime/json-file-repo.js'
import { LocalFileSystemPort } from '../src/runtime/local-file-system.js'
import { PiRpcDriver } from '../src/runtime/pi-rpc-driver.js'
import type {
  DelegationDriver,
  DelegationDriverSpawnRequest,
  DelegationSessionHandle,
} from '../src/services/delegation-ports.js'
import { DelegationService } from '../src/services/delegation-service.js'
import type { DispatchMetadata, SessionDispatcher } from '../src/services/ports.js'
import { WakeupService } from '../src/services/wakeup-service.js'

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
})
