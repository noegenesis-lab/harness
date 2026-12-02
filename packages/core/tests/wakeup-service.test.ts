import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { RuleTarget } from '../src/domain/types.js'
import { ChildProcessScriptRunner } from '../src/runtime/child-process-runner.js'
import { ChildProcessStreamFactory } from '../src/runtime/child-process-stream.js'
import { InMemoryWakeupRepository } from '../src/runtime/in-memory-repo.js'
import { LocalFileSystemPort } from '../src/runtime/local-file-system.js'
import type {
  DispatchMetadata,
  SessionDispatcher,
  StreamProcessFactory,
} from '../src/services/ports.js'
import { StreamSourceManager } from '../src/services/stream-manager.js'
import { WakeupService } from '../src/services/wakeup-service.js'
import { createWakeupToolSpecs } from '../src/tools/tool-specs.js'

interface RecordedDispatch {
  kind: 'inject' | 'followup' | 'steer'
  target: RuleTarget
  text: string
  meta: DispatchMetadata
}

function createFakeDispatcher(onlineSessions = new Set<string>(['sess-main'])): {
  dispatcher: SessionDispatcher
  dispatches: RecordedDispatch[]
} {
  const dispatches: RecordedDispatch[] = []
  const dispatcher: SessionDispatcher = {
    async inject(target, text, meta) {
      if (target.kind === 'session' && onlineSessions.has(target.sessionId)) {
        dispatches.push({ kind: 'inject', target, text, meta })
        return { delivered: true, sessionId: target.sessionId }
      }
      return { delivered: false }
    },
    async wakeup(target, mode, text, meta) {
      dispatches.push({ kind: mode, target, text, meta })
      return { sessionId: target.kind === 'session' ? target.sessionId : 'sess-new-1' }
    },
  }
  return { dispatcher, dispatches }
}

describe('services/WakeupService integration', () => {
  let workDir: string

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), 'noema-wakeup-test-'))
  })

  afterEach(async () => {
    await rm(workDir, { recursive: true, force: true })
  })

  it('enforces the core invariant: external events never wake unless Agent rule script returns followup/steer', async () => {
    const repo = new InMemoryWakeupRepository()
    const fsPort = new LocalFileSystemPort(join(workDir, 'default-scripts'))
    const { dispatcher, dispatches } = createFakeDispatcher()

    const service = new WakeupService({
      repository: repo,
      runner: new ChildProcessScriptRunner(),
      streamFactory: new ChildProcessStreamFactory(),
      dispatcher,
      fs: fsPort,
    })

    // Agent chooses its own custom file path outside the default directory!
    const customPath = join(workDir, 'my-custom-dir', 'qq-gate.mjs')
    await service.saveScript({
      id: 'qq-gate',
      name: 'QQ Keyword Gate',
      kind: 'trigger',
      path: customPath,
      content: `
        const raw = await new Promise((resolve) => {
          let buf = '';
          process.stdin.on('data', (c) => buf += c);
          process.stdin.on('end', () => resolve(buf));
        });
        const input = JSON.parse(raw);
        const events = input.incomingEvents ?? [];
        const keyword = input.params.keyword;
        const hits = events.filter((e) => String(e.payload?.text ?? '').includes(keyword));
        const seen = (input.state.seen ?? 0) + events.length;
        if (hits.length > 0) {
          process.stdout.write(JSON.stringify({
            action: 'followup',
            prompt: 'Matched keyword: ' + keyword,
            context: hits.map((h) => ({ title: 'QQ Hit', content: h.payload.text })),
            nextState: { seen }
          }));
        } else {
          process.stdout.write(JSON.stringify({
            action: 'stage',
            context: events.map((e) => ({ title: 'Chatter', content: e.payload.text })),
            nextState: { seen }
          }));
        }
      `,
    })

    // Reuse the SAME script across two rules with different params & independent states
    await service.putRule({
      id: 'qq-prod',
      name: 'QQ Prod Alerts',
      target: { kind: 'session', sessionId: 'sess-main' },
      trigger: { ref: { kind: 'id', id: 'qq-gate' }, params: { keyword: 'P0' } },
      drivers: [{ kind: 'event', source: 'qq:*' }],
    })
    await service.putRule({
      id: 'qq-release',
      name: 'QQ Release Watch',
      target: { kind: 'session', sessionId: 'sess-other' },
      trigger: { ref: { kind: 'id', id: 'qq-gate' }, params: { keyword: 'RELEASE' } },
      drivers: [{ kind: 'event', source: 'qq:*' }],
    })

    // Ingest noisy chat messages -> staged, ZERO wakeups!
    await service.ingestContextEvent({
      source: 'qq:group:100',
      payload: { text: 'good morning everyone' },
      dedupeKey: 'm1',
    })
    await service.ingestContextEvent({
      source: 'qq:group:100',
      payload: { text: 'lunch time?' },
      dedupeKey: 'm2',
    })
    // Duplicate dedupeKey should be ignored
    const dup = await service.ingestContextEvent({
      source: 'qq:group:100',
      payload: { text: 'lunch time?' },
      dedupeKey: 'm2',
    })
    expect(dup.deduplicated).toBe(true)
    expect(dispatches).toHaveLength(0)
    expect(service.getRule('qq-prod')?.state).toEqual({ seen: 2 })
    expect(service.getRule('qq-prod')?.stagedContextCount).toBe(2)

    // Now ingest a message matching ONLY qq-prod's keyword
    await service.ingestContextEvent({
      source: 'qq:group:100',
      payload: { text: 'P0 database latency spike' },
      dedupeKey: 'm3',
    })

    expect(dispatches).toHaveLength(1)
    expect(dispatches[0]?.kind).toBe('followup')
    expect(dispatches[0]?.target).toEqual({ kind: 'session', sessionId: 'sess-main' })
    expect(dispatches[0]?.text).toContain('P0 database latency spike')
    // Previously staged chatter was flushed into the wakeup!
    expect(dispatches[0]?.text).toContain('good morning everyone')
    expect(service.getRule('qq-prod')?.stagedContextCount).toBe(0)
    // Second rule stayed silent and kept its own cursor
    expect(service.getRule('qq-release')?.state).toEqual({ seen: 3 })
    expect(service.getRule('qq-release')?.stagedContextCount).toBe(3)

    await service.dispose()
  })

  it('supports two-stage lazy context scripts (Himalaya pattern), Shell scripts, and dry-run testRule', async () => {
    const repo = new InMemoryWakeupRepository()
    const fsPort = new LocalFileSystemPort(join(workDir, 'default-scripts'))
    const { dispatcher, dispatches } = createFakeDispatcher()
    const service = new WakeupService({
      repository: repo,
      runner: new ChildProcessScriptRunner(),
      streamFactory: new ChildProcessStreamFactory(),
      dispatcher,
      fs: fsPort,
    })

    // Shell context script (verifying language freedom!)
    const shellCtxPath = join(workDir, 'fetch-mail-body.sh')
    await service.saveScript({
      id: 'mail-body',
      name: 'Mail Body Fetcher',
      kind: 'context',
      path: shellCtxPath,
      content: `#!/usr/bin/env bash
cat >/dev/null
echo "Full email body for invoice #99"
`,
    })

    // Trigger script referencing context script dynamically via invokeContexts
    await service.saveScript({
      id: 'mail-trigger',
      name: 'Mail Trigger',
      kind: 'trigger',
      content: `
        const raw = await new Promise((r) => { let s = ''; process.stdin.on('data', c => s += c); process.stdin.on('end', () => r(s)); });
        const input = JSON.parse(raw);
        if (input.state.done) {
          process.stdout.write(JSON.stringify({ action: 'noop' }));
        } else {
          process.stdout.write(JSON.stringify({
            action: 'followup',
            prompt: 'Urgent invoice email',
            invokeContexts: [{ script: 'mail-body', title: 'Invoice Body' }],
            nextState: { done: true }
          }));
        }
      `,
    })

    await service.putRule({
      id: 'mail-rule',
      name: 'Invoice Mail Watch',
      target: { kind: 'session', sessionId: 'sess-main' },
      trigger: { ref: { kind: 'id', id: 'mail-trigger' } },
      drivers: [{ kind: 'interval', intervalMs: 60_000 }],
    })

    // Dry-run first: must return preview WITHOUT mutating state or waking!
    const dry = await service.testRule('mail-rule')
    expect(dry.ok).toBe(true)
    expect(dry.decision?.action).toBe('followup')
    expect(dry.composedPreview).toContain('### Invoice Body')
    expect(dry.composedPreview).toContain('Full email body for invoice #99')
    expect(dispatches).toHaveLength(0)
    expect(service.getRule('mail-rule')?.state).toEqual({})

    // Real run: wakes once and persists nextState across a simulated restart
    await service.runRuleNow('mail-rule')
    expect(dispatches).toHaveLength(1)
    expect(dispatches[0]?.text).toContain('Full email body for invoice #99')
    await service.dispose()

    // Simulated restart over the same persisted repository
    const restarted = new WakeupService({
      repository: repo,
      runner: new ChildProcessScriptRunner(),
      streamFactory: new ChildProcessStreamFactory(),
      dispatcher,
      fs: fsPort,
    })
    expect(restarted.getRule('mail-rule')?.state).toEqual({ done: true })
    await restarted.runRuleNow('mail-rule')
    // Second run sees persisted state.done=true -> noop, no extra wakeup
    expect(dispatches).toHaveLength(1)
    await restarted.dispose()
  })

  it('supervises Managed Stream Sources (NDJSON & line) with batchWindowMs coalescing and SIGINT shutdown', async () => {
    const repo = new InMemoryWakeupRepository()
    const fsPort = new LocalFileSystemPort(join(workDir, 'default-scripts'))
    const { dispatcher, dispatches } = createFakeDispatcher()

    const service = new WakeupService({
      repository: repo,
      runner: new ChildProcessScriptRunner(),
      streamFactory: new ChildProcessStreamFactory(),
      dispatcher,
      fs: fsPort,
    })

    // Fake CLI emitting 3 NDJSON events rapidly (like `qq-cli event watch --continuous`)
    const streamCliPath = join(workDir, 'fake-qq-stream.mjs')
    await fsPort.writeFile(
      streamCliPath,
      `
      process.on('SIGINT', () => { process.exit(130); });
      console.log(JSON.stringify({ type: 'ready', scope: 'bot-1' }));
      console.log(JSON.stringify({ type: 'message', eventId: 'e1', text: 'hi' }));
      console.log(JSON.stringify({ type: 'message', eventId: 'e2', text: 'URGENT server down' }));
      setInterval(() => {}, 1000);
      `,
    )

    // Rule script that wakes ONLY when incoming batch contains URGENT
    await service.saveScript({
      id: 'batch-rule-script',
      name: 'Batch Rule',
      kind: 'trigger',
      content: `
        const raw = await new Promise((r) => { let s = ''; process.stdin.on('data', c => s += c); process.stdin.on('end', () => r(s)); });
        const input = JSON.parse(raw);
        const batch = input.incomingEvents ?? [];
        const urgent = batch.find((e) => String(e.payload?.text ?? '').includes('URGENT'));
        if (urgent) {
          process.stdout.write(JSON.stringify({
            action: 'followup',
            prompt: 'Batch size=' + batch.length + ' urgent=' + urgent.payload.text
          }));
        } else {
          process.stdout.write(JSON.stringify({ action: 'noop' }));
        }
      `,
    })

    await service.putRule({
      id: 'qq-stream-rule',
      name: 'QQ Stream Rule',
      target: { kind: 'session', sessionId: 'sess-main' },
      trigger: { ref: { kind: 'id', id: 'batch-rule-script' } },
      drivers: [{ kind: 'event', source: 'qq-main', batchWindowMs: 120 }],
    })

    await service.putStreamSource({
      id: 'qq-main',
      name: 'Fake QQ Stream',
      command: [process.execPath, streamCliPath],
      parseMode: 'ndjson',
      enabled: true,
      restartPolicy: { enabled: false },
    })

    await service.start()

    // Wait for stream events + 120ms batch window + rule script execution
    const deadline = Date.now() + 5_000
    while (dispatches.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40))
    }

    expect(dispatches).toHaveLength(1)
    // All 3 NDJSON records were coalesced into one single evaluation batch!
    expect(dispatches[0]?.text).toContain('Batch size=3')
    expect(dispatches[0]?.text).toContain('URGENT server down')

    const status = service.getStreamSource('qq-main')
    expect(status?.runtime.eventCount).toBe(3)

    await service.dispose()
  })

  it('guards followup reentry until onSessionTurnEnd and supports turn_end driver', async () => {
    const repo = new InMemoryWakeupRepository()
    const fsPort = new LocalFileSystemPort(join(workDir, 'default-scripts'))
    const { dispatcher, dispatches } = createFakeDispatcher()

    const service = new WakeupService({
      repository: repo,
      runner: new ChildProcessScriptRunner(),
      streamFactory: new ChildProcessStreamFactory(),
      dispatcher,
      fs: fsPort,
    })

    await service.saveScript({
      id: 'stepper',
      name: 'Autonomous Stepper',
      kind: 'trigger',
      content: `
        const raw = await new Promise((r) => { let s = ''; process.stdin.on('data', c => s += c); process.stdin.on('end', () => r(s)); });
        const input = JSON.parse(raw);
        const step = (input.state.step ?? 0) + 1;
        if (step <= 2) {
          process.stdout.write(JSON.stringify({
            action: 'followup',
            prompt: 'Continue step ' + step,
            nextState: { step }
          }));
        } else {
          process.stdout.write(JSON.stringify({ action: 'noop', deactivate: true, nextState: { step } }));
        }
      `,
    })

    await service.putRule({
      id: 'auto-loop',
      name: 'Auto Loop',
      target: { kind: 'session', sessionId: 'sess-main' },
      trigger: { ref: { kind: 'id', id: 'stepper' } },
      drivers: [{ kind: 'turn_end' }],
    })

    // First manual start wakes step 1
    await service.runRuleNow('auto-loop')
    expect(dispatches).toHaveLength(1)
    expect(dispatches[0]?.text).toContain('Continue step 1')

    // Another run before turn_end is deferred (no duplicate stacking)
    const suppressed = await service.runRuleNow('auto-loop')
    expect(suppressed?.suppressedReason).toBe('awaiting_turn_end')
    expect(dispatches).toHaveLength(1)

    // Session finishes turn -> turn_end fires step 2!
    await service.onSessionTurnEnd('sess-main')
    expect(dispatches).toHaveLength(2)
    expect(dispatches[1]?.text).toContain('Continue step 2')

    // Session finishes turn 2 -> script deactivates itself
    await service.onSessionTurnEnd('sess-main')
    expect(service.getRule('auto-loop')?.status).toBe('completed')
    expect(dispatches).toHaveLength(2)

    await service.dispose()
  })

  it('records dispatch failures and advances nextRunAt instead of spinning in a 0ms retry loop', async () => {
    const repo = new InMemoryWakeupRepository()
    const fsPort = new LocalFileSystemPort(join(workDir, 'default-scripts'))
    let nowMs = Date.parse('2026-12-02T10:00:00.000Z')
    const clock = { now: () => nowMs }

    const failingDispatcher: SessionDispatcher = {
      async inject() {
        throw new Error('inject unavailable')
      },
      async wakeup() {
        throw new Error('Target session deleted')
      },
    }

    const service = new WakeupService({
      repository: repo,
      runner: new ChildProcessScriptRunner(),
      streamFactory: new ChildProcessStreamFactory(),
      dispatcher: failingDispatcher,
      fs: fsPort,
      clock,
    })

    await service.saveScript({
      id: 'always-wake',
      name: 'Always Wake',
      kind: 'trigger',
      content: `process.stdout.write(JSON.stringify({ action: 'followup', prompt: 'Hello' }));`,
    })

    await service.putRule({
      id: 'retry-rule',
      name: 'Retry Rule',
      target: { kind: 'session', sessionId: 'sess-gone' },
      trigger: { ref: { kind: 'id', id: 'always-wake' } },
      drivers: [{ kind: 'interval', intervalMs: 60_000 }],
      limits: { maxConsecutiveErrors: 2 },
    })

    // Stage context beforehand to verify dispatch failure does not consume staged context
    await repo.putStagedContext({
      id: 'st-1',
      scopeKey: 'session:sess-gone',
      ruleId: 'retry-rule',
      ruleName: 'Retry Rule',
      content: 'Important context',
      createdAt: new Date(nowMs).toISOString(),
    })

    // Advance clock to due time and tick
    nowMs += 60_000
    await service.tickDueRules()

    const afterFirst = service.getRule('retry-rule')
    expect(afterFirst?.consecutiveErrors).toBe(1)
    expect(afterFirst?.lastEvaluation?.ok).toBe(false)
    expect(afterFirst?.lastEvaluation?.error).toContain('Target session deleted')
    expect(Date.parse(afterFirst?.nextRunAt ?? '')).toBe(nowMs + 60_000)
    expect(afterFirst?.stagedContextCount).toBe(1)

    // Tool layer must reject invalid limits upfront
    const putTool = createWakeupToolSpecs(service).find((s) => s.name === 'wakeup_rule_put')
    await expect(
      putTool?.execute(
        {
          name: 'Bad Limits',
          trigger: { ref: { kind: 'id', id: 'always-wake' } },
          drivers: [{ kind: 'interval', intervalMs: 60_000 }],
          limits: { cooldownMs: 'not-a-number' },
        },
        { sessionId: 'sess-main' },
      ),
    ).rejects.toThrow()

    await service.dispose()
  })

  it('serializes concurrent StreamSourceManager.sync calls for the same id without leaking processes', async () => {
    let activeCount = 0
    let maxConcurrent = 0
    let spawnCount = 0
    const factory: StreamProcessFactory = {
      spawn() {
        spawnCount += 1
        activeCount += 1
        maxConcurrent = Math.max(maxConcurrent, activeCount)
        return {
          pid: 1000 + spawnCount,
          async stop() {
            await new Promise((r) => setTimeout(r, 30))
            activeCount -= 1
          },
        }
      },
    }

    const manager = new StreamSourceManager(
      factory,
      () => {},
      { now: () => Date.now() },
      { info() {}, warn() {}, error() {} },
    )
    const baseRecord = {
      id: 's1',
      name: 'Stream 1',
      command: ['fake'],
      parseMode: 'ndjson' as const,
      enabled: true,
      createdAt: '2026-12-02T00:00:00.000Z',
      updatedAt: '2026-12-02T00:00:00.000Z',
    }

    await manager.sync(baseRecord)
    await Promise.all([manager.sync(baseRecord), manager.sync(baseRecord)])
    expect(maxConcurrent).toBe(1)
    expect(activeCount).toBe(1)

    await manager.stopAll()
    expect(activeCount).toBe(0)
  })
})
