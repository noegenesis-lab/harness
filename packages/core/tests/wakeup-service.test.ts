import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  ChildProcessScriptRunner,
  ChildProcessStreamFactory,
  createWakeupToolSpecs,
  type DispatchMetadata,
  InMemoryWakeupRepository,
  LocalFileSystemPort,
  type RuleTarget,
  type SessionDispatcher,
  type StreamProcessFactory,
  StreamSourceManager,
  WakeupService,
} from '../src/index.js'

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

  it('filters and summarizes wakeup_rule_list by default while supporting status, includeCompleted, limit, full, and id', async () => {
    const repo = new InMemoryWakeupRepository()
    const fsPort = new LocalFileSystemPort(join(workDir, 'default-scripts'))
    const { dispatcher } = createFakeDispatcher()
    const service = new WakeupService({
      repository: repo,
      runner: new ChildProcessScriptRunner(),
      streamFactory: new ChildProcessStreamFactory(),
      dispatcher,
      fs: fsPort,
    })

    await service.saveScript({
      id: 'noop-script',
      name: 'Noop Script',
      kind: 'trigger',
      content: `process.stdout.write(JSON.stringify({ action: 'noop', nextState: { secretBlob: 'LARGE_STATE_PAYLOAD' } }));`,
    })

    await service.putRule({
      id: 'active-rule',
      name: 'Active Rule',
      target: { kind: 'session', sessionId: 'sess-main' },
      trigger: { ref: { kind: 'id', id: 'noop-script' }, params: { huge: 'param-blob' } },
      drivers: [{ kind: 'interval', intervalMs: 60_000 }],
      state: { cursor: 'abc' },
    })
    await service.runRuleNow('active-rule')

    await service.putRule({
      id: 'paused-rule',
      name: 'Paused Rule',
      target: { kind: 'session', sessionId: 'sess-main' },
      trigger: { ref: { kind: 'id', id: 'noop-script' } },
      drivers: [{ kind: 'turn_end' }],
      enabled: false,
    })

    await service.putRule({
      id: 'delegate-notify-old',
      name: 'Historical Delegation Notify',
      target: { kind: 'session', sessionId: 'sess-main' },
      trigger: { ref: { kind: 'id', id: 'noop-script' } },
      drivers: [{ kind: 'event', source: 'delegation:old' }],
    })
    await service.completeRule('delegate-notify-old')

    await service.putRule({
      id: 'once-done',
      name: 'Completed Once Rule',
      target: { kind: 'session', sessionId: 'sess-main' },
      trigger: { ref: { kind: 'id', id: 'noop-script' } },
      drivers: [{ kind: 'once', runAt: '2026-12-01T00:00:00.000Z' }],
    })
    await service.completeRule('once-done')

    const listTool = createWakeupToolSpecs(service).find((s) => s.name === 'wakeup_rule_list')
    expect(listTool).toBeDefined()

    // 1. Default call: omits completed rules and returns compact summaries
    const defaultRes = (await listTool?.execute({}, {})) as {
      rules: Array<Record<string, unknown>>
      totalCount: number
      truncated?: boolean
    }
    expect(defaultRes.totalCount).toBe(2)
    expect(defaultRes.truncated).toBeUndefined()
    expect(defaultRes.rules.map((r) => r.id)).toEqual(['active-rule', 'paused-rule'])

    const activeSummary = defaultRes.rules[0]
    expect(activeSummary).toMatchObject({
      id: 'active-rule',
      name: 'Active Rule',
      status: 'active',
      target: { kind: 'session', sessionId: 'sess-main' },
      driverKinds: ['interval'],
      stagedContextCount: 0,
      waitingForTurnEnd: false,
    })
    expect(typeof activeSummary?.updatedAt).toBe('string')
    expect(typeof activeSummary?.nextRunAt).toBe('string')
    expect(activeSummary?.lastEvaluation).toMatchObject({
      ok: true,
      action: 'noop',
      wokeUp: false,
    })
    // Compact summary must omit large state, trigger, drivers, and verbose eval fields
    expect(activeSummary).not.toHaveProperty('state')
    expect(activeSummary).not.toHaveProperty('trigger')
    expect(activeSummary).not.toHaveProperty('drivers')
    expect(activeSummary?.lastEvaluation).not.toHaveProperty('durationMs')
    expect(activeSummary?.lastEvaluation).not.toHaveProperty('triggerKind')

    // 2. includeCompleted: true returns all 4 rules (including delegate-notify-old)
    const allRes = (await listTool?.execute({ includeCompleted: true }, {})) as {
      rules: Array<Record<string, unknown>>
      totalCount: number
      truncated?: boolean
    }
    expect(allRes.totalCount).toBe(4)
    expect(allRes.truncated).toBeUndefined()
    expect(allRes.rules.map((r) => r.id)).toEqual([
      'active-rule',
      'delegate-notify-old',
      'once-done',
      'paused-rule',
    ])

    // 3. status: 'completed' returns only completed rules even without includeCompleted
    const completedRes = (await listTool?.execute({ status: 'completed' }, {})) as {
      rules: Array<Record<string, unknown>>
      totalCount: number
    }
    expect(completedRes.totalCount).toBe(2)
    expect(completedRes.rules.map((r) => r.id)).toEqual(['delegate-notify-old', 'once-done'])

    // 4. full: true returns full RuleView records including state and trigger
    const fullRes = (await listTool?.execute({ status: 'active', full: true }, {})) as {
      rules: Array<Record<string, unknown>>
      totalCount: number
    }
    expect(fullRes.totalCount).toBe(1)
    expect(fullRes.rules[0]?.state).toEqual({ secretBlob: 'LARGE_STATE_PAYLOAD' })
    expect(fullRes.rules[0]?.trigger).toEqual({
      ref: { kind: 'id', id: 'noop-script' },
      params: { huge: 'param-blob' },
    })

    // 5. limit + totalCount + truncated
    const limitedRes = (await listTool?.execute({ includeCompleted: true, limit: 2 }, {})) as {
      rules: Array<Record<string, unknown>>
      totalCount: number
      truncated?: boolean
    }
    expect(limitedRes.totalCount).toBe(4)
    expect(limitedRes.truncated).toBe(true)
    expect(limitedRes.rules).toHaveLength(2)

    const exactLimitRes = (await listTool?.execute({ includeCompleted: true, limit: 4 }, {})) as {
      rules: Array<Record<string, unknown>>
      totalCount: number
      truncated?: boolean
    }
    expect(exactLimitRes.totalCount).toBe(4)
    expect(exactLimitRes.truncated).toBeUndefined()
    expect(exactLimitRes.rules).toHaveLength(4)

    // 6. id lookup returns full rule unchanged
    const byId = (await listTool?.execute({ id: 'active-rule' }, {})) as {
      found: boolean
      rule?: Record<string, unknown>
    }
    expect(byId.found).toBe(true)
    expect(byId.rule?.state).toEqual({ secretBlob: 'LARGE_STATE_PAYLOAD' })
    expect(byId.rule?.trigger).toBeDefined()
    expect(await listTool?.execute({ id: 'missing-rule' }, {})).toEqual({
      found: false,
      id: 'missing-rule',
    })

    // 7. Rejects invalid filter / pagination parameters
    await expect(listTool?.execute({ status: 'unknown' }, {})).rejects.toThrow()
    await expect(listTool?.execute({ limit: 0 }, {})).rejects.toThrow()
    await expect(listTool?.execute({ limit: 1.5 }, {})).rejects.toThrow()
    await expect(listTool?.execute({ includeCompleted: 'yes' }, {})).rejects.toThrow()
    await expect(listTool?.execute({ full: 1 }, {})).rejects.toThrow()

    await service.dispose()
  })

  it('deduplicates wakeup_rule_test output across decision, contextBlocks, and composedPreview', async () => {
    const repo = new InMemoryWakeupRepository()
    const fsPort = new LocalFileSystemPort(join(workDir, 'default-scripts'))
    const { dispatcher } = createFakeDispatcher()
    const service = new WakeupService({
      repository: repo,
      runner: new ChildProcessScriptRunner(),
      streamFactory: new ChildProcessStreamFactory(),
      dispatcher,
      fs: fsPort,
    })

    await service.saveScript({
      id: 'ctx-extra',
      name: 'Extra Context',
      kind: 'context',
      content: `process.stdout.write('INVOKED_UNIQUE_MARKER_789');`,
    })

    await service.saveScript({
      id: 'mode-trigger',
      name: 'Mode Trigger',
      kind: 'trigger',
      content: `
        const chunks = [];
        for await (const chunk of process.stdin) chunks.push(chunk);
        const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const mode = input.params.mode;
        if (mode === 'followup') {
          process.stdout.write(JSON.stringify({
            action: 'followup',
            prompt: 'Inspect alert',
            context: [{ title: 'Inline', content: 'INLINE_UNIQUE_MARKER_123' }],
            invokeContexts: [{ script: 'ctx-extra', title: 'Extra' }],
            nextState: { checked: true },
          }));
        } else if (mode === 'stage') {
          process.stdout.write(JSON.stringify({
            action: 'stage',
            context: [{ title: 'Staged', content: 'STAGED_UNIQUE_MARKER_456' }],
            nextState: { staged: true },
          }));
        } else if (mode === 'noop') {
          process.stdout.write(JSON.stringify({ action: 'noop' }));
        } else {
          process.stderr.write('boom');
          process.exit(1);
        }
      `,
    })

    await service.putRule({
      id: 'dedup-rule',
      name: 'Dedup Rule',
      target: { kind: 'session', sessionId: 'sess-main' },
      trigger: { ref: { kind: 'id', id: 'mode-trigger' }, params: { mode: 'followup' } },
      drivers: [{ kind: 'turn_end' }],
    })

    // 1. followup: composedPreview embeds all contexts once; decision.context & contextBlocks omitted
    const followupRes = await service.testRule('dedup-rule', {
      overrideParams: { mode: 'followup' },
    })
    expect(followupRes.ok).toBe(true)
    expect(followupRes.decision?.action).toBe('followup')
    expect(followupRes.decision?.prompt).toBe('Inspect alert')
    expect(followupRes.decision?.nextState).toEqual({ checked: true })
    expect(followupRes.decision).not.toHaveProperty('context')
    expect(followupRes.contextBlocks).toBeUndefined()
    expect(followupRes.contextBlockCount).toBe(2)
    expect(followupRes.composedPreview).toContain('INLINE_UNIQUE_MARKER_123')
    expect(followupRes.composedPreview).toContain('INVOKED_UNIQUE_MARKER_789')
    const followupSerialized = JSON.stringify(followupRes)
    expect(followupSerialized.split('INLINE_UNIQUE_MARKER_123')).toHaveLength(2)
    expect(followupSerialized.split('INVOKED_UNIQUE_MARKER_789')).toHaveLength(2)

    // 2. stage: no composedPreview; contextBlocks included once; decision.context omitted
    const stageRes = await service.testRule('dedup-rule', {
      overrideParams: { mode: 'stage' },
    })
    expect(stageRes.ok).toBe(true)
    expect(stageRes.decision?.action).toBe('stage')
    expect(stageRes.decision).not.toHaveProperty('context')
    expect(stageRes.composedPreview).toBeUndefined()
    expect(stageRes.contextBlockCount).toBe(1)
    expect(stageRes.contextBlocks).toEqual([
      { title: 'Staged', content: 'STAGED_UNIQUE_MARKER_456' },
    ])
    const stageSerialized = JSON.stringify(stageRes)
    expect(stageSerialized.split('STAGED_UNIQUE_MARKER_456')).toHaveLength(2)

    // 3. noop: omits contextBlocks with contextBlockCount: 0
    const noopRes = await service.testRule('dedup-rule', {
      overrideParams: { mode: 'noop' },
    })
    expect(noopRes.ok).toBe(true)
    expect(noopRes.decision?.action).toBe('noop')
    expect(noopRes.decision).not.toHaveProperty('context')
    expect(noopRes.composedPreview).toBeUndefined()
    expect(noopRes.contextBlocks).toBeUndefined()
    expect(noopRes.contextBlockCount).toBe(0)

    // 4. trigger failure: omits contextBlocks with contextBlockCount: 0
    const failRes = await service.testRule('dedup-rule', {
      overrideParams: { mode: 'fail' },
    })
    expect(failRes.ok).toBe(false)
    expect(failRes.contextBlocks).toBeUndefined()
    expect(failRes.contextBlockCount).toBe(0)
    expect(failRes.error).toBeDefined()

    await service.dispose()
  })
})
