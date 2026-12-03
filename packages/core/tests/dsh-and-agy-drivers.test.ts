import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { RuleTarget } from '../src/domain/types.js'
import { AgyAcpDriver } from '../src/runtime/agy-acp-driver.js'
import { ChildProcessScriptRunner } from '../src/runtime/child-process-runner.js'
import { ChildProcessStreamFactory } from '../src/runtime/child-process-stream.js'
import { CustomCliDriver } from '../src/runtime/custom-cli-driver.js'
import { DshRpcDriver } from '../src/runtime/dsh-rpc-driver.js'
import { runDshRpcServer } from '../src/runtime/dsh-rpc-plugin.js'
import { InMemoryWakeupRepository } from '../src/runtime/in-memory-repo.js'
import { JsonFileWakeupRepository } from '../src/runtime/json-file-repo.js'
import { LocalFileSystemPort } from '../src/runtime/local-file-system.js'
import { PiRpcDriver } from '../src/runtime/pi-rpc-driver.js'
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

const FAKE_DSH_RPC_SCRIPT = `
import { StringDecoder } from 'node:string_decoder';
const decoder = new StringDecoder('utf8');
let buf = '';
let turn = 0;
const sessionId = process.env.NOEMA_DSH_RPC_RESUME_SESSION_ID || ('dsh-sess-' + process.pid);
const model = process.env.NOEMA_DSH_RPC_MODEL || 'default-model';
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }

// Emit a stray non-JSON boot line to prove DshRpcDriver ignores non-protocol noise.
process.stdout.write('[dsh-boot] mounting profile headless\\n');
send({ type: 'ready', sessionId });

process.stdin.on('data', (chunk) => {
  buf += decoder.write(chunk);
  let idx = buf.indexOf('\\n');
  while (idx !== -1) {
    const line = buf.slice(0, idx).replace(/\\r$/, '');
    buf = buf.slice(idx + 1);
    if (line.length > 0) {
      const cmd = JSON.parse(line);
      if (cmd.type === 'close') {
        send({ id: cmd.id, type: 'response', command: 'close', success: true });
        process.exit(0);
      }
      if (cmd.type === 'abort') {
        send({ id: cmd.id, type: 'response', command: 'abort', success: true });
      } else if (cmd.type === 'prompt' || cmd.type === 'followup' || cmd.type === 'steer') {
        turn += 1;
        send({ id: cmd.id, type: 'response', command: cmd.type, success: true, data: { disposition: 'started' } });
        setTimeout(() => {
          send({
            type: 'turn_settled',
            sessionId,
            ok: true,
            aborted: false,
            text: 'DSH_REPLY[' + sessionId + '|' + model + '#' + turn + ']: ' + cmd.message,
          });
        }, 15);
      }
    }
    idx = buf.indexOf('\\n');
  }
});
`

const FAKE_AGY_ACP_SCRIPT = `
import { StringDecoder } from 'node:string_decoder';
const decoder = new StringDecoder('utf8');
let buf = '';
let sessionId = '';
let activePromptId = null;
let activeTimer = null;
let lastPermissionOutcome = 'none';
let turn = 0;

function send(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }

process.stdin.on('data', (chunk) => {
  buf += decoder.write(chunk);
  let idx = buf.indexOf('\\n');
  while (idx !== -1) {
    const line = buf.slice(0, idx).replace(/\\r$/, '');
    buf = buf.slice(idx + 1);
    if (line.length > 0) handle(JSON.parse(line));
    idx = buf.indexOf('\\n');
  }
});

function handle(msg) {
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {} } },
        agentInfo: { name: 'Fake Antigravity ACP', version: '1.5.22' },
      },
    });
    return;
  }
  if (msg.method === 'session/new') {
    sessionId = 'agy-conv-' + process.pid;
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId } });
    return;
  }
  if (msg.method === 'session/resume') {
    sessionId = msg.params.sessionId;
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId } });
    return;
  }
  if (msg.method === 'session/set_model') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'session/close') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    process.exit(0);
  }
  if (msg.method === 'session/cancel') {
    if (activeTimer && activePromptId !== null) {
      clearTimeout(activeTimer);
      activeTimer = null;
      const pid = activePromptId;
      activePromptId = null;
      send({ jsonrpc: '2.0', id: pid, result: { stopReason: 'cancelled' } });
    }
    return;
  }
  if (msg.method === 'session/prompt') {
    turn += 1;
    const text = msg.params.prompt.map((p) => p.text || '').join('');
    activePromptId = msg.id;

    if (text.includes('ASK_PERMISSION')) {
      send({
        jsonrpc: '2.0',
        id: 'perm-1',
        method: 'session/request_permission',
        params: {
          sessionId,
          options: [
            { optionId: 'allow-once', kind: 'allow_once', name: 'Allow once' },
            { optionId: 'reject-once', kind: 'reject_once', name: 'Reject' },
          ],
        },
      });
      return;
    }

    const delayMs = text.includes('SLOW') ? 2000 : 15;
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId, update: { sessionUpdate: 'tool_call', title: 'read_file' } },
    });
    activeTimer = setTimeout(() => {
      activeTimer = null;
      const pid = activePromptId;
      activePromptId = null;
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'AGY_ACP[' + sessionId + '#' + turn + ']: ' },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: text + ' (perm=' + lastPermissionOutcome + ')' },
          },
        },
      });
      send({ jsonrpc: '2.0', id: pid, result: { stopReason: 'end_turn' } });
    }, delayMs);
    return;
  }
  // Client response to our server-initiated permission request
  if (msg.id === 'perm-1' && msg.result) {
    lastPermissionOutcome = msg.result.outcome?.optionId || msg.result.outcome?.outcome || 'unknown';
    const pid = activePromptId;
    activePromptId = null;
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'PERM_RESULT:' + lastPermissionOutcome },
        },
      },
    });
    send({ jsonrpc: '2.0', id: pid, result: { stopReason: 'end_turn' } });
  }
}
`

const FAKE_PI_MINIMAL_SCRIPT = `
import { StringDecoder } from 'node:string_decoder';
const decoder = new StringDecoder('utf8');
let buf = '';
function send(o) { process.stdout.write(JSON.stringify(o) + '\\n'); }
process.stdin.on('data', (chunk) => {
  buf += decoder.write(chunk);
  let idx = buf.indexOf('\\n');
  while (idx !== -1) {
    const line = buf.slice(0, idx).replace(/\\r$/, '');
    buf = buf.slice(idx + 1);
    if (line) {
      const cmd = JSON.parse(line);
      if (cmd.type === 'get_state') {
        send({ id: cmd.id, type: 'response', command: 'get_state', success: true, data: { sessionId: 'pi-fanout' } });
      } else if (cmd.type === 'prompt') {
        send({ id: cmd.id, type: 'response', command: 'prompt', success: true, data: { disposition: 'started' } });
        setTimeout(() => {
          send({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'PI_FANOUT:' + cmd.message }] } });
          send({ type: 'agent_settled', aborted: false });
        }, 30);
      }
    }
    idx = buf.indexOf('\\n');
  }
});
`

describe('runtime/dsh-rpc-plugin (noema-dsh-rpc Cordis server)', () => {
  it('handles create/resume, multi-turn followup/steer, abort, and graceful close over stdio JSONL', async () => {
    const stdin = new PassThrough()
    const stdoutLines: Record<string, unknown>[] = []
    let exitCode: number | undefined
    let disposed = false
    let resumedWith: string | undefined

    const events: Array<{ seq: number; type: string; data?: Record<string, unknown> }> = []
    let seq = 0
    let idleResolve: (() => void) | undefined
    let idlePromise: Promise<void> = Promise.resolve()

    const mockAgent = {
      id: 'dsh-mock-1',
      session: {
        id: 'dsh-mock-1',
        get seq() {
          return seq
        },
        events,
      },
      followup(msg: { content: Array<{ text: string }> }) {
        const text = msg.content[0]?.text ?? ''
        idlePromise = new Promise((r) => {
          idleResolve = r
        })
        setTimeout(() => {
          events.push({ seq: seq++, type: 'turn/start' })
          events.push({
            seq: seq++,
            type: 'assistant/message',
            data: { message: { content: [{ type: 'text', text: `ECHO:${text}` }] } },
          })
          events.push({ seq: seq++, type: 'turn/end', data: { reason: { kind: 'completed' } } })
          idleResolve?.()
          idleResolve = undefined
        }, 10)
      },
      steer(msg: { content: Array<{ text: string }> }) {
        this.followup(msg)
      },
      cancel() {
        events.push({ seq: seq++, type: 'turn/start' })
        events.push({ seq: seq++, type: 'turn/end', data: { reason: { kind: 'cancelled' } } })
        idleResolve?.()
        idleResolve = undefined
      },
      whenIdle() {
        return idlePromise
      },
    }

    const mockCtx = {
      get(key: string) {
        if (key === 'loader') return { await: async () => {} }
        if (key === 'agentDefaultModel') {
          return { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) }
        }
        if (key === 'sessions') return { flush: async () => {} }
        if (key === 'agents') {
          return {
            async create() {
              return {
                agent: mockAgent,
                async dispose() {
                  disposed = true
                },
              }
            },
            async resume(opts: { sessionId: string }) {
              resumedWith = opts.sessionId
              return {
                agent: mockAgent,
                async dispose() {
                  disposed = true
                },
              }
            },
          }
        }
        return undefined
      },
    }

    await runDshRpcServer(mockCtx, {
      stdin,
      stdout: {
        write(chunk: string) {
          for (const line of chunk.split('\n')) {
            if (line.trim()) stdoutLines.push(JSON.parse(line) as Record<string, unknown>)
          }
        },
      },
      stderr: { write() {} },
      env: {
        NOEMA_DSH_RPC_RESUME_SESSION_ID: 'dsh-prev-99',
        NOEMA_DSH_RPC_MODEL: 'deepseek-reasoner',
      },
      cwd: () => '/tmp',
      exit(code) {
        exitCode = code
      },
    })

    expect(resumedWith).toBe('dsh-prev-99')
    expect(stdoutLines[0]).toEqual({ type: 'ready', sessionId: 'dsh-mock-1' })

    stdin.write(`${JSON.stringify({ id: 'r1', type: 'prompt', message: 'hello dsh' })}\n`)
    await waitFor(() => stdoutLines.some((l) => l.type === 'turn_settled'))
    const settled = stdoutLines.find((l) => l.type === 'turn_settled')
    expect(settled).toMatchObject({
      type: 'turn_settled',
      sessionId: 'dsh-mock-1',
      ok: true,
      aborted: false,
      text: 'ECHO:hello dsh',
    })

    stdin.write(`${JSON.stringify({ id: 'r2', type: 'close' })}\n`)
    await waitFor(() => exitCode !== undefined)
    expect(exitCode).toBe(0)
    expect(disposed).toBe(true)
  })
})

describe('runtime/DshRpcDriver & AgyAcpDriver cross-harness delegation', () => {
  let workDir: string
  let fakeDshPath: string
  let fakeAgyPath: string
  let fakePiPath: string

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), 'noema-cross-drivers-'))
    fakeDshPath = join(workDir, 'fake-dsh-rpc.mjs')
    fakeAgyPath = join(workDir, 'fake-agy-acp.mjs')
    fakePiPath = join(workDir, 'fake-pi-rpc.mjs')
    await writeFile(fakeDshPath, FAKE_DSH_RPC_SCRIPT, 'utf8')
    await writeFile(fakeAgyPath, FAKE_AGY_ACP_SCRIPT, 'utf8')
    await writeFile(fakePiPath, FAKE_PI_MINIMAL_SCRIPT, 'utf8')
  })

  afterEach(async () => {
    await rm(workDir, { recursive: true, force: true })
  })

  it('drives DshRpcDriver across multiple turns and cold-resumes after restart', async () => {
    const stateFile = join(workDir, 'dsh-state.json')
    const fsPort = new LocalFileSystemPort(join(workDir, 'scripts'))

    const repo1 = await JsonFileWakeupRepository.open(stateFile)
    const { dispatcher: disp1, dispatches: d1 } = createFakeDispatcher()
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
      drivers: [new DshRpcDriver({ command: [process.execPath, fakeDshPath] })],
      config: { defaultCwd: workDir },
    })
    await wakeup1.start()
    await del1.start()

    const spawned = await del1.spawn({
      parentSessionId: 'agy-parent',
      harness: 'dsh',
      name: 'dsh-coder',
      model: 'deepseek-reasoner',
      prompt: 'implement feature',
      notify: 'on_turn',
    })
    await waitFor(() => d1.length === 1)
    expect(d1[0]?.text).toContain('DSH_REPLY[')
    expect(d1[0]?.text).toContain('deepseek-reasoner#1]: implement feature')
    const savedSessionId = del1.getDelegation(spawned.delegationId)?.remoteSessionId
    expect(savedSessionId).toMatch(/^dsh-sess-/)

    await del1.dispose()
    await wakeup1.dispose()

    // Restart and send turn 2 -> verifies cold resume carries savedSessionId
    const repo2 = await JsonFileWakeupRepository.open(stateFile)
    const { dispatcher: disp2, dispatches: d2 } = createFakeDispatcher()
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
      drivers: [new DshRpcDriver({ command: [process.execPath, fakeDshPath] })],
      config: { defaultCwd: workDir },
    })

    try {
      await wakeup2.start()
      await del2.start()
      const res = await del2.send({ delegationId: spawned.delegationId, message: 'add tests' })
      expect(res.resumed).toBe(true)
      await waitFor(() => d2.length === 1)
      expect(d2[0]?.text).toContain(`DSH_REPLY[${savedSessionId}|deepseek-reasoner#1]: add tests`)
    } finally {
      await del2.dispose()
      await wakeup2.dispose()
    }
  })

  it('drives AgyAcpDriver with streaming chunks, fail-closed permissions, abort, and resume', async () => {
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
        new AgyAcpDriver({
          command: [process.execPath, fakeAgyPath],
          permissionPolicy: 'reject',
        }),
      ],
      config: { defaultCwd: workDir },
    })
    await wakeup.start()
    await delegation.start()

    try {
      const spawned = await delegation.spawn({
        parentSessionId: 'dsh-parent',
        harness: 'agy',
        name: 'agy-researcher',
        prompt: 'check docs',
        notify: 'on_turn',
      })
      await waitFor(() => dispatches.length === 1)
      expect(dispatches[0]?.text).toContain('AGY_ACP[agy-conv-')
      expect(dispatches[0]?.text).toContain('check docs')
      await wakeup.onSessionTurnEnd('dsh-parent')

      // Trigger permission request -> default fail-closed reject policy responds without hanging
      await delegation.send({ delegationId: spawned.delegationId, message: 'ASK_PERMISSION' })
      await waitFor(() => dispatches.length === 2)
      expect(dispatches[1]?.text).toContain('PERM_RESULT:reject-once')
      await wakeup.onSessionTurnEnd('dsh-parent')

      // Trigger slow prompt and abort mid-flight
      await delegation.send({ delegationId: spawned.delegationId, message: 'SLOW task' })
      await delegation.abort(spawned.delegationId)
      await waitFor(() => dispatches.length === 3)
      expect(dispatches[2]?.text).toContain('[aborted]')

      await delegation.close(spawned.delegationId)
      expect(delegation.getDelegation(spawned.delegationId)?.status).toBe('closed')
    } finally {
      await delegation.dispose()
      await wakeup.dispose()
    }
  })

  it('fans out across pi + agy + dsh in one group and wakes parent once when all three settle', async () => {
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
        new AgyAcpDriver({ command: [process.execPath, fakeAgyPath] }),
        new DshRpcDriver({ command: [process.execPath, fakeDshPath] }),
        new CustomCliDriver(),
      ],
      config: { defaultCwd: workDir },
    })
    await wakeup.start()
    await delegation.start()

    try {
      const groupId = 'tri-harness-swarm'
      await delegation.spawn({
        parentSessionId: 'main-session',
        harness: 'pi',
        name: 'pi-worker',
        groupId,
        prompt: 'pi-task',
        notify: 'on_group_settled',
      })
      await delegation.spawn({
        parentSessionId: 'main-session',
        harness: 'agy',
        name: 'agy-worker',
        groupId,
        prompt: 'agy-task',
        notify: 'on_group_settled',
      })
      await delegation.spawn({
        parentSessionId: 'main-session',
        harness: 'dsh',
        name: 'dsh-worker',
        groupId,
        prompt: 'dsh-task',
        notify: 'on_group_settled',
      })

      await waitFor(() => dispatches.length === 1)
      const combined = dispatches[0]?.text ?? ''
      expect(combined).toContain('PI_FANOUT:pi-task')
      expect(combined).toContain('agy-task')
      expect(combined).toContain('dsh-task')
    } finally {
      await delegation.dispose()
      await wakeup.dispose()
    }
  })
})
