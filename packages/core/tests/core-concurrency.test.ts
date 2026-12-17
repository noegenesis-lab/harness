import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import * as core from '../src/index.js'
import {
  AgyAcpDriver,
  createHarnessToolSpecs,
  createWakeupToolSpecs,
  type DelegationDriver,
  type DelegationDriverSpawnRequest,
  DelegationService,
  type DshRpcIo,
  type FileSystemPort,
  harnessToolMetadata,
  InMemoryWakeupRepository,
  type JsonObject,
  type JsonPrimitive,
  type JsonValue,
  type RuleRecord,
  type ScriptExecutionRequest,
  type ScriptExecutionResult,
  type ScriptRunner,
  type SessionDispatcher,
  type StreamProcessFactory,
  scriptRecordValidator,
  WakeupService,
} from '../src/index.js'
import { computeGroupRuleId } from '../src/services/delegation-notifications.js'

const BASELINE_PUBLIC_RUNTIME_EXPORTS = [
  'AgyAcpDriver',
  'ChildProcessScriptRunner',
  'ChildProcessStreamFactory',
  'CodexAppServerDriver',
  'CustomCliDriver',
  'DEFAULT_DELEGATION_PREVIEW_CHARS',
  'DEFAULT_MAX_STDOUT_BYTES',
  'DEFAULT_TIMEOUT_MS',
  'DELEGATION_HARNESSES',
  'DelegationService',
  'DshRpcDriver',
  'InMemoryWakeupRepository',
  'JsonFileWakeupRepository',
  'LfLineSplitter',
  'LocalFileSystemPort',
  'PiRpcDriver',
  'StreamSourceManager',
  'WakeupService',
  'apply',
  'checkPreEvaluationGuards',
  'checkWakeupActionGuards',
  'composeWakeupMessage',
  'computeNextRunAt',
  'createDefaultDelegationDrivers',
  'createDelegationToolSpecs',
  'createHarnessToolSpecs',
  'createWakeupToolSpecs',
  'delegationRecordValidator',
  'evaluateBuiltinTrigger',
  'inject',
  'matchesEventSource',
  'name',
  'nextCronOccurrence',
  'noopLogger',
  'parseContextProviderOutput',
  'parseCronExpression',
  'parseDelegationRecord',
  'parseRuleDriver',
  'parseRuleLimits',
  'parseRuleRecord',
  'parseRuleTarget',
  'parseScriptDecision',
  'parseScriptRecord',
  'parseScriptRef',
  'parseScriptSource',
  'parseStagedContextRecord',
  'parseStreamSourceRecord',
  'pruneHourlyWakeups',
  'pruneWakeupTimestamps',
  'ruleRecordValidator',
  'runDshRpcServer',
  'scriptRecordValidator',
  'shouldPauseOnError',
  'stagedContextRecordValidator',
  'streamSourceRecordValidator',
  'systemClock',
] as const

function createFakeFs(): FileSystemPort {
  const files = new Map<string, string>()
  return {
    async writeFile(p, content) {
      files.set(p, content)
    },
    async readFile(p) {
      const content = files.get(p)
      if (content === undefined) throw new Error(`ENOENT: ${p}`)
      return content
    },
    async exists(p) {
      return files.has(p)
    },
    defaultScriptsDir() {
      return '/tmp/noema-core-concurrency-scripts'
    },
  }
}

function createNoopStreamFactory(): StreamProcessFactory {
  return {
    spawn() {
      return { async stop() {} }
    },
  }
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('core public export baseline & concurrency hardening', () => {
  it('preserves all baseline runtime exports from package root', () => {
    const actual = Object.keys(core)
    for (const symbol of BASELINE_PUBLIC_RUNTIME_EXPORTS) {
      expect(actual, `missing baseline export: ${symbol}`).toContain(symbol)
    }
    // Internal modules must stay private and not leak into root exports
    expect(actual).not.toContain('KeyedQueue')
    expect(actual).not.toContain('StdioChildSession')
    expect(actual).not.toContain('JsonlTransport')
    expect(actual).not.toContain('PendingRequests')
  })

  it('keeps static harnessToolMetadata identical to createHarnessToolSpecs metadata and preserves public types & built ESM overlay', async () => {
    const _jsonPrim: JsonPrimitive = 'ok'
    const _jsonObj: JsonObject = { a: _jsonPrim }
    const _jsonVal: JsonValue = [_jsonObj]
    const _dshIo: Partial<DshRpcIo> = {}
    expect(_jsonVal).toBeDefined()
    expect(_dshIo).toBeDefined()

    const repo = new InMemoryWakeupRepository()
    const fs = createFakeFs()
    const wakeupService = new WakeupService({
      repository: repo,
      runner: {
        async run() {
          return { exitCode: 0, stdout: '{}', stderr: '', timedOut: false, durationMs: 0 }
        },
      },
      streamFactory: createNoopStreamFactory(),
      dispatcher: {
        async inject() {
          return { delivered: false }
        },
        async wakeup() {
          return { sessionId: 's' }
        },
      },
      fs,
    })
    const delegationService = new DelegationService({
      repository: repo,
      wakeupService,
      fs,
      drivers: [],
    })
    const specs = createHarnessToolSpecs(wakeupService, delegationService)
    expect(harnessToolMetadata).toHaveLength(9)
    expect(specs.map(({ execute: _exec, ...meta }) => meta)).toEqual(harnessToolMetadata)

    // Verify compiled ESM dist overlay resolution (no .ts fallback)
    const distOverlayPath = fileURLToPath(
      new URL('../dist/runtime/drivers/dsh/overlay.js', import.meta.url),
    )
    if (existsSync(distOverlayPath)) {
      const distOverlay = (await import(distOverlayPath)) as {
        resolveDefaultDshRpcPluginUrl(): string
      }
      const pluginUrl = distOverlay.resolveDefaultDshRpcPluginUrl()
      expect(pluginUrl.endsWith('/dist/runtime/drivers/dsh/dsh-rpc-plugin.js')).toBe(true)
      expect(existsSync(fileURLToPath(pluginUrl))).toBe(true)
    }

    // Legacy computeGroupRuleId compatibility (fragment <= 32, hash === 8)
    const ruleId = computeGroupRuleId('sess-parent', 'my-long-group-name-with-more-than-24-chars')
    expect(ruleId).toMatch(/^delegate-group-my-long-group-name-with-more-tha-[0-9a-f]{8}$/)
  })

  it('does not resurrect or dispatch a rule deleted mid-evaluation', async () => {
    const repo = new InMemoryWakeupRepository()
    const gate = deferred<ScriptExecutionResult>()
    const runner: ScriptRunner = {
      run: () => gate.promise,
    }
    const wakeups: string[] = []
    const dispatcher: SessionDispatcher = {
      async inject() {
        return { delivered: true }
      },
      async wakeup(_target, _mode, text) {
        wakeups.push(text)
        return { sessionId: 'sess-1' }
      },
    }
    const service = new WakeupService({
      repository: repo,
      runner,
      streamFactory: createNoopStreamFactory(),
      dispatcher,
      fs: createFakeFs(),
    })

    const rule = await service.putRule({
      id: 'rule-del',
      name: 'Delete Me',
      target: { kind: 'session', sessionId: 'sess-1' },
      trigger: { ref: { kind: 'command', command: ['fake'] } },
      drivers: [{ kind: 'event', source: 'ping' }],
    })

    const evalPromise = service.ingestContextEvent({ source: 'ping', payload: {} })
    await Promise.resolve()
    expect(await service.deleteRule(rule.id)).toBe(true)

    gate.resolve({
      exitCode: 0,
      stdout: JSON.stringify({ action: 'followup', prompt: 'should not wake' }),
      stderr: '',
      timedOut: false,
      durationMs: 5,
    })
    await evalPromise

    expect(wakeups).toHaveLength(0)
    expect(service.getRule(rule.id)).toBeUndefined()
    await service.dispose()
  })

  it('preserves incomingEvents across deferred followups and replays them on onSessionTurnEnd', async () => {
    const repo = new InMemoryWakeupRepository()
    const seenEvents: Array<readonly unknown[]> = []
    const runner: ScriptRunner = {
      async run(req: ScriptExecutionRequest) {
        const input = JSON.parse(req.stdinJson) as { incomingEvents?: unknown[] }
        seenEvents.push(input.incomingEvents ?? [])
        if (!input.incomingEvents || input.incomingEvents.length === 0) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ action: 'noop' }),
            stderr: '',
            timedOut: false,
            durationMs: 1,
          }
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            action: 'followup',
            prompt: `events:${input.incomingEvents.length}`,
          }),
          stderr: '',
          timedOut: false,
          durationMs: 1,
        }
      },
    }
    const wakeups: string[] = []
    const dispatcher: SessionDispatcher = {
      async inject() {
        return { delivered: true }
      },
      async wakeup(_target, _mode, text) {
        wakeups.push(text)
        return { sessionId: 'sess-1' }
      },
    }
    const service = new WakeupService({
      repository: repo,
      runner,
      streamFactory: createNoopStreamFactory(),
      dispatcher,
      fs: createFakeFs(),
    })

    await service.putRule({
      id: 'rule-ev',
      name: 'Event Rule',
      target: { kind: 'session', sessionId: 'sess-1' },
      trigger: { ref: { kind: 'command', command: ['fake'] } },
      drivers: [{ kind: 'event', source: 'alerts' }],
    })

    // First event wakes and sets awaitingTurnEndByRule
    await service.ingestContextEvent({ source: 'alerts', payload: { n: 1 } })
    expect(wakeups).toHaveLength(1)

    // Second & third events arrive while turn is active -> deferred with preserved events
    await service.ingestContextEvent({ source: 'alerts', payload: { n: 2 } })
    await service.ingestContextEvent({ source: 'alerts', payload: { n: 3 } })
    expect(wakeups).toHaveLength(1)

    // Turn ends -> re-evaluates once with BOTH preserved events
    await service.onSessionTurnEnd('sess-1')
    expect(wakeups).toHaveLength(2)
    expect(wakeups[1]).toContain('events:2')
    expect(seenEvents[seenEvents.length - 1]).toHaveLength(2)
    await service.dispose()
  })

  it('prevents concurrent tickDueRules from double-executing a due once rule', async () => {
    const repo = new InMemoryWakeupRepository()
    let nowMs = Date.parse('2026-12-14T00:00:00.000Z')
    const runGate = deferred<ScriptExecutionResult>()
    let runCount = 0
    const runner: ScriptRunner = {
      run() {
        runCount += 1
        return runGate.promise
      },
    }
    const dispatcher: SessionDispatcher = {
      async inject() {
        return { delivered: true }
      },
      async wakeup() {
        return { sessionId: 'sess-1' }
      },
    }
    const service = new WakeupService({
      repository: repo,
      runner,
      streamFactory: createNoopStreamFactory(),
      dispatcher,
      fs: createFakeFs(),
      clock: { now: () => nowMs },
    })

    await service.putRule({
      id: 'rule-once',
      name: 'Once Rule',
      target: { kind: 'session', sessionId: 'sess-1' },
      trigger: { ref: { kind: 'command', command: ['fake'] } },
      drivers: [{ kind: 'once', runAt: '2026-12-14T00:00:10.000Z' }],
    })

    nowMs = Date.parse('2026-12-14T00:00:15.000Z')
    const t1 = service.tickDueRules()
    const t2 = service.tickDueRules()
    runGate.resolve({
      exitCode: 0,
      stdout: JSON.stringify({ action: 'followup', prompt: 'once', deactivate: true }),
      stderr: '',
      timedOut: false,
      durationMs: 1,
    })
    await Promise.all([t1, t2])
    expect(runCount).toBe(1)
    await service.dispose()
  })

  it('prevents two concurrent rules sharing a scopeKey from double-consuming staged context', async () => {
    const repo = new InMemoryWakeupRepository()
    const runner: ScriptRunner = {
      async run() {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            action: 'followup',
            prompt: 'wake',
            flushStagedContext: true,
          }),
          stderr: '',
          timedOut: false,
          durationMs: 1,
        }
      },
    }
    const wakeupGate = deferred<void>()
    let firstWakeStarted = false
    const wakeups: string[] = []
    const dispatcher: SessionDispatcher = {
      async inject() {
        return { delivered: true }
      },
      async wakeup(_target, _mode, text) {
        wakeups.push(text)
        if (!firstWakeStarted) {
          firstWakeStarted = true
          await wakeupGate.promise
        }
        return { sessionId: 'sess-shared' }
      },
    }
    const service = new WakeupService({
      repository: repo,
      runner,
      streamFactory: createNoopStreamFactory(),
      dispatcher,
      fs: createFakeFs(),
    })

    await repo.putStagedContext({
      id: 'staged-1',
      scopeKey: 'session:sess-shared',
      ruleId: 'seed',
      ruleName: 'Seed',
      content: 'UNIQUE_STAGED_NOTE',
      createdAt: '2026-12-14T00:00:00.000Z',
    })

    await service.putRule({
      id: 'rule-a',
      name: 'Rule A',
      target: { kind: 'session', sessionId: 'sess-shared' },
      trigger: { ref: { kind: 'command', command: ['fake'] } },
      drivers: [{ kind: 'event', source: 'go' }],
    })
    await service.putRule({
      id: 'rule-b',
      name: 'Rule B',
      target: { kind: 'session', sessionId: 'sess-shared' },
      trigger: { ref: { kind: 'command', command: ['fake'] } },
      drivers: [{ kind: 'event', source: 'go' }],
    })

    const p = service.ingestContextEvent({ source: 'go', payload: {} })
    await vi.waitFor(() => expect(firstWakeStarted).toBe(true))
    wakeupGate.resolve()
    await p

    expect(wakeups).toHaveLength(2)
    const countWithStaged = wakeups.filter((m) => m.includes('UNIQUE_STAGED_NOTE')).length
    expect(countWithStaged).toBe(1)
    await service.dispose()
  })

  it('rejects invalid ScriptKind and StreamParseMode in tool specs and service', async () => {
    const repo = new InMemoryWakeupRepository()
    const service = new WakeupService({
      repository: repo,
      runner: {
        async run() {
          return { exitCode: 0, stdout: '{}', stderr: '', timedOut: false, durationMs: 0 }
        },
      },
      streamFactory: createNoopStreamFactory(),
      dispatcher: {
        async inject() {
          return { delivered: false }
        },
        async wakeup() {
          return { sessionId: 's' }
        },
      },
      fs: createFakeFs(),
    })

    const specs = createWakeupToolSpecs(service)
    const scriptTool = specs.find((s) => s.name === 'wakeup_script_manage')
    const sourceTool = specs.find((s) => s.name === 'wakeup_source_manage')
    expect(scriptTool).toBeDefined()
    expect(sourceTool).toBeDefined()

    await expect(
      scriptTool?.execute({ action: 'save', name: 'bad', kind: 'bogus', command: ['echo'] }, {}),
    ).rejects.toThrow(/kind/i)
    await expect(
      sourceTool?.execute({ action: 'put', name: 'bad', command: ['echo'], parseMode: 'xml' }, {}),
    ).rejects.toThrow(/parseMode/i)
    await service.dispose()
  })

  it('fixes delegation lock unhandled rejections, cancel-during-spawn, rejected send status, and full open-turn crash failure', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)

    try {
      const repo = new InMemoryWakeupRepository()
      const fs = createFakeFs()
      const wakeupService = new WakeupService({
        repository: repo,
        runner: {
          async run() {
            return { exitCode: 0, stdout: '{}', stderr: '', timedOut: false, durationMs: 0 }
          },
        },
        streamFactory: createNoopStreamFactory(),
        dispatcher: {
          async inject() {
            return { delivered: true }
          },
          async wakeup() {
            return { sessionId: 'parent' }
          },
        },
        fs,
      })

      const spawnGate = deferred<void>()
      const closeSpy = vi.fn(async () => {})
      let spawnCount = 0
      let lastRequest: DelegationDriverSpawnRequest | undefined
      let failNextSend = false

      const fakeDriver: DelegationDriver = {
        harness: 'pi',
        async spawn(request) {
          spawnCount += 1
          lastRequest = request
          if (spawnCount === 1) {
            await spawnGate.promise
          }
          return {
            remoteSessionId: `remote-${spawnCount}`,
            async send() {
              if (failNextSend) {
                failNextSend = false
                throw new Error('send rejected')
              }
            },
            async abort() {},
            close: closeSpy,
          }
        },
      }

      const delegation = new DelegationService({
        repository: repo,
        wakeupService,
        fs,
        drivers: [fakeDriver],
      })

      // 1. Caught rejection inside withDelegationLock must NOT trigger unhandledRejection
      await expect(delegation.send({ delegationId: 'missing', message: 'hi' })).rejects.toThrow(
        'not found',
      )
      await new Promise((r) => setTimeout(r, 20))
      expect(unhandled).toHaveLength(0)

      // 2. Cancel during driver startup must keep status 'cancelled' and close late handle
      const spawnPromise = delegation.spawn({
        harness: 'pi',
        prompt: 'start slow',
        parentSessionId: 'parent',
      })
      await vi.waitFor(() => expect(delegation.listDelegations()).toHaveLength(1))
      const firstId = delegation.listDelegations()[0]?.id as string
      await delegation.close(firstId, true)
      spawnGate.resolve()
      await expect(spawnPromise).rejects.toThrow(/cancelled/i)
      expect(delegation.getDelegation(firstId)?.status).toBe('cancelled')
      expect(closeSpy).toHaveBeenCalled()

      // 3. Rejected second send keeps delegation 'running' while turn 1 is still open;
      //    unexpected exit fails ALL open turns.
      const res2 = await delegation.spawn({
        harness: 'pi',
        prompt: 'turn 1',
        parentSessionId: 'parent',
      })
      failNextSend = true
      await expect(
        delegation.send({ delegationId: res2.delegationId, message: 'turn 2 fail' }),
      ).rejects.toThrow('send rejected')
      const afterFailedSecond = delegation.getDelegation(res2.delegationId)
      expect(afterFailedSecond?.status).toBe('running')
      expect(afterFailedSecond?.turns[0]?.settledAt).toBeUndefined()
      expect(afterFailedSecond?.turns[1]?.ok).toBe(false)

      // Queue another open turn then crash process -> BOTH open turns (1 & 3) fail
      await delegation.send({ delegationId: res2.delegationId, message: 'turn 3' })
      lastRequest?.onExit(1, null, 'boom')
      await vi.waitFor(() =>
        expect(delegation.getDelegation(res2.delegationId)?.status).toBe('failed'),
      )
      const afterCrash = delegation.getDelegation(res2.delegationId)
      expect(afterCrash?.turns.every((t) => t.settledAt !== undefined)).toBe(true)
      expect(afterCrash?.turns[0]?.ok).toBe(false)
      expect(afterCrash?.turns[2]?.ok).toBe(false)

      await delegation.dispose()
      await wakeupService.dispose()
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('does not hold delegation mutation lock while slow wakeup scripts process turn_settled', async () => {
    const repo = new InMemoryWakeupRepository()
    const fs = createFakeFs()
    const slowRuleGate = deferred<ScriptExecutionResult>()
    let ruleStarted = false
    const wakeupService = new WakeupService({
      repository: repo,
      runner: {
        run() {
          ruleStarted = true
          return slowRuleGate.promise
        },
      },
      streamFactory: createNoopStreamFactory(),
      dispatcher: {
        async inject() {
          return { delivered: true }
        },
        async wakeup() {
          return { sessionId: 'parent' }
        },
      },
      fs,
    })

    await wakeupService.putRule({
      id: 'slow-observer',
      name: 'Slow Observer',
      target: { kind: 'session', sessionId: 'parent' },
      trigger: { ref: { kind: 'command', command: ['slow'] } },
      drivers: [{ kind: 'event', source: 'delegation:*' }],
    })

    let childReq: DelegationDriverSpawnRequest | undefined
    const delegation = new DelegationService({
      repository: repo,
      wakeupService,
      fs,
      drivers: [
        {
          harness: 'pi',
          async spawn(req) {
            childReq = req
            return {
              remoteSessionId: 'r1',
              async send() {},
              async abort() {},
              async close() {},
            }
          },
        },
      ],
    })

    const { delegationId } = await delegation.spawn({
      harness: 'pi',
      prompt: 'first',
      parentSessionId: 'parent',
      notify: 'manual',
    })

    childReq?.onTurnSettled({ ok: true, text: 'done 1' })
    await vi.waitFor(() => expect(ruleStarted).toBe(true))

    // Even while slow-observer is blocked, send() on the delegation must NOT block!
    const sendRes = await delegation.send({ delegationId, message: 'second' })
    expect(sendRes.turnIndex).toBe(2)

    slowRuleGate.resolve({
      exitCode: 0,
      stdout: JSON.stringify({ action: 'noop' }),
      stderr: '',
      timedOut: false,
      durationMs: 5,
    })
    await delegation.dispose()
    await wakeupService.dispose()
  })

  it('keeps pause and delete durable across delayed repository writes with concurrent events', async () => {
    const inner = new InMemoryWakeupRepository()
    let writeDelayMs = 20
    const delayedRepo = {
      listScripts: () => inner.listScripts(),
      getScript: (id: string) => inner.getScript(id),
      putScript: (r: Parameters<typeof inner.putScript>[0]) => inner.putScript(r),
      deleteScript: (id: string) => inner.deleteScript(id),
      listStreamSources: () => inner.listStreamSources(),
      getStreamSource: (id: string) => inner.getStreamSource(id),
      putStreamSource: (r: Parameters<typeof inner.putStreamSource>[0]) => inner.putStreamSource(r),
      deleteStreamSource: (id: string) => inner.deleteStreamSource(id),
      listRules: () => inner.listRules(),
      getRule: (id: string) => inner.getRule(id),
      async putRule(r: RuleRecord) {
        await new Promise((res) => setTimeout(res, writeDelayMs))
        return inner.putRule(r)
      },
      async deleteRule(id: string) {
        await new Promise((res) => setTimeout(res, writeDelayMs))
        return inner.deleteRule(id)
      },
      listStagedContexts: (k?: string) => inner.listStagedContexts(k),
      putStagedContext: (r: Parameters<typeof inner.putStagedContext>[0]) =>
        inner.putStagedContext(r),
      deleteStagedContexts: (ids: readonly string[]) => inner.deleteStagedContexts(ids),
      listDelegations: () => inner.listDelegations(),
      getDelegation: (id: string) => inner.getDelegation(id),
      putDelegation: (r: Parameters<typeof inner.putDelegation>[0]) => inner.putDelegation(r),
      deleteDelegation: (id: string) => inner.deleteDelegation(id),
    }

    const service = new WakeupService({
      repository: delayedRepo,
      runner: {
        async run() {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ action: 'followup', prompt: 'hi' }),
            stderr: '',
            timedOut: false,
            durationMs: 1,
          }
        },
      },
      streamFactory: createNoopStreamFactory(),
      dispatcher: {
        async inject() {
          return { delivered: true }
        },
        async wakeup() {
          return { sessionId: 'sess-1' }
        },
      },
      fs: createFakeFs(),
    })

    writeDelayMs = 0
    await service.putRule({
      id: 'rule-p',
      name: 'Pause Race',
      target: { kind: 'session', sessionId: 'sess-1' },
      trigger: { ref: { kind: 'command', command: ['fake'] } },
      drivers: [{ kind: 'event', source: 'ev' }],
    })
    writeDelayMs = 25
    await Promise.all([
      service.pauseRule('rule-p'),
      service.ingestContextEvent({ source: 'ev', payload: { n: 1 } }),
    ])
    expect(service.getRule('rule-p')?.status).toBe('paused')

    await service.resumeRule('rule-p')
    const [deleted] = await Promise.all([
      service.deleteRule('rule-p'),
      service.ingestContextEvent({ source: 'ev', payload: { n: 2 } }),
    ])
    expect(deleted).toBe(true)
    expect(service.getRule('rule-p')).toBeUndefined()
    await service.dispose()
  })

  it('invalidates old deferred events when replacing a rule definition for another session', async () => {
    const repo = new InMemoryWakeupRepository()
    const wakeups: Array<{ sessionId: string; text: string }> = []
    const service = new WakeupService({
      repository: repo,
      runner: {
        async run(req) {
          const input = JSON.parse(req.stdinJson) as {
            incomingEvents?: Array<{ payload?: { secret?: string } }>
          }
          const secret = input.incomingEvents?.[0]?.payload?.secret ?? 'none'
          return {
            exitCode: 0,
            stdout: JSON.stringify({ action: 'followup', prompt: `secret=${secret}` }),
            stderr: '',
            timedOut: false,
            durationMs: 1,
          }
        },
      },
      streamFactory: createNoopStreamFactory(),
      dispatcher: {
        async inject() {
          return { delivered: true }
        },
        async wakeup(target, _mode, text) {
          const sessionId = target.kind === 'session' ? target.sessionId : 'new'
          wakeups.push({ sessionId, text })
          return { sessionId }
        },
      },
      fs: createFakeFs(),
    })

    await service.putRule({
      id: 'shared-id',
      name: 'Rule A',
      target: { kind: 'session', sessionId: 'session-A' },
      trigger: { ref: { kind: 'command', command: ['fake'] } },
      drivers: [{ kind: 'event', source: 'src-a' }],
    })
    await service.ingestContextEvent({ source: 'src-a', payload: { secret: 'A1' } })
    await service.ingestContextEvent({ source: 'src-a', payload: { secret: 'A2-DEFERRED' } })

    await service.putRule({
      id: 'shared-id',
      name: 'Rule B',
      target: { kind: 'session', sessionId: 'session-B' },
      trigger: { ref: { kind: 'command', command: ['fake'] } },
      drivers: [{ kind: 'event', source: 'src-b' }],
    })
    await service.onSessionTurnEnd('session-B')

    expect(wakeups.filter((w) => w.sessionId === 'session-B')).toHaveLength(0)
    await service.dispose()
  })

  it('serializes simultaneous group settlements into one wakeup, reactivates completed groups, and blocks send while starting', async () => {
    const repo = new InMemoryWakeupRepository()
    const fs = createFakeFs()
    const wakeups: string[] = []
    const wakeupService = new WakeupService({
      repository: repo,
      runner: {
        async run() {
          return { exitCode: 0, stdout: '{}', stderr: '', timedOut: false, durationMs: 0 }
        },
      },
      streamFactory: createNoopStreamFactory(),
      dispatcher: {
        async inject() {
          return { delivered: true }
        },
        async wakeup(_target, _mode, text) {
          wakeups.push(text)
          return { sessionId: 'parent' }
        },
      },
      fs,
    })

    const requests: DelegationDriverSpawnRequest[] = []
    const startingGate = deferred<void>()
    let holdNextSpawn = false
    const delegation = new DelegationService({
      repository: repo,
      wakeupService,
      fs,
      drivers: [
        {
          harness: 'pi',
          async spawn(req) {
            requests.push(req)
            if (holdNextSpawn) {
              holdNextSpawn = false
              await startingGate.promise
            }
            return {
              remoteSessionId: `r-${requests.length}`,
              async send() {},
              async abort() {},
              async close() {},
            }
          },
        },
      ],
    })

    const a = await delegation.spawn({
      harness: 'pi',
      prompt: 'task A',
      parentSessionId: 'parent',
      groupId: 'grp-1',
      notify: 'on_group_settled',
    })
    const b = await delegation.spawn({
      harness: 'pi',
      prompt: 'task B',
      parentSessionId: 'parent',
      groupId: 'grp-1',
      notify: 'on_group_settled',
    })

    requests[0]?.onTurnSettled({ ok: true, text: 'OUTPUT_A' })
    requests[1]?.onTurnSettled({ ok: true, text: 'OUTPUT_B' })
    await vi.waitFor(() => expect(wakeups).toHaveLength(1))
    await new Promise((r) => setTimeout(r, 30))
    expect(wakeups).toHaveLength(1)
    expect(wakeups[0]).toContain('OUTPUT_A')
    expect(wakeups[0]).toContain('OUTPUT_B')

    await delegation.close(a.delegationId)
    await delegation.close(b.delegationId)
    expect(wakeupService.getRule(a.notifyRuleId as string)?.status).toBe('completed')

    const c = await delegation.spawn({
      harness: 'pi',
      prompt: 'task C',
      parentSessionId: 'parent',
      groupId: 'grp-1',
      notify: 'on_group_settled',
    })
    expect(wakeupService.getRule(c.notifyRuleId as string)?.status).toBe('active')

    holdNextSpawn = true
    const slowSpawn = delegation.spawn({
      harness: 'pi',
      prompt: 'slow start',
      parentSessionId: 'parent',
    })
    await vi.waitFor(() =>
      expect(delegation.listDelegations({ status: 'starting' })).toHaveLength(1),
    )
    const startingId = delegation.listDelegations({ status: 'starting' })[0]?.id as string
    await expect(
      delegation.send({ delegationId: startingId, message: 'too early' }),
    ).rejects.toThrow(/still starting/i)
    startingGate.resolve()
    await slowSpawn

    await delegation.dispose()
    await wakeupService.dispose()
  })

  it('allows empty argv args, avoids 0ms scheduler spin on claimed rules, and avoids unhandledRejection on callback failure or fast close exit', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)
    try {
      const inner = new InMemoryWakeupRepository()
      let listRuleCalls = 0
      let nowMs = Date.parse('2026-12-14T00:00:00.000Z')
      const slowGate = deferred<ScriptExecutionResult>()
      const trackedRepo = {
        listScripts: () => inner.listScripts(),
        getScript: (id: string) => inner.getScript(id),
        putScript: (r: Parameters<typeof inner.putScript>[0]) => inner.putScript(r),
        deleteScript: (id: string) => inner.deleteScript(id),
        listStreamSources: () => inner.listStreamSources(),
        getStreamSource: (id: string) => inner.getStreamSource(id),
        putStreamSource: (r: Parameters<typeof inner.putStreamSource>[0]) =>
          inner.putStreamSource(r),
        deleteStreamSource: (id: string) => inner.deleteStreamSource(id),
        listRules: () => {
          listRuleCalls += 1
          return inner.listRules()
        },
        getRule: (id: string) => inner.getRule(id),
        putRule: (r: RuleRecord) => inner.putRule(r),
        deleteRule: (id: string) => inner.deleteRule(id),
        listStagedContexts: (k?: string) => inner.listStagedContexts(k),
        putStagedContext: (r: Parameters<typeof inner.putStagedContext>[0]) =>
          inner.putStagedContext(r),
        deleteStagedContexts: (ids: readonly string[]) => inner.deleteStagedContexts(ids),
        listDelegations: () => inner.listDelegations(),
        getDelegation: (id: string) => inner.getDelegation(id),
        putDelegation: (r: Parameters<typeof inner.putDelegation>[0]) => inner.putDelegation(r),
        deleteDelegation: (id: string) => inner.deleteDelegation(id),
      }

      const service = new WakeupService({
        repository: trackedRepo,
        runner: { run: () => slowGate.promise },
        streamFactory: createNoopStreamFactory(),
        dispatcher: {
          async inject() {
            return { delivered: false }
          },
          async wakeup() {
            return { sessionId: 's' }
          },
        },
        fs: createFakeFs(),
        clock: { now: () => nowMs },
      })
      await service.start()

      const specs = createWakeupToolSpecs(service)
      const scriptTool = specs.find((s) => s.name === 'wakeup_script_manage')
      const saved = (await scriptTool?.execute(
        { action: 'save', name: 'empty-arg', command: ['echo', ''] },
        {},
      )) as { script: unknown }
      expect(scriptRecordValidator.safeParse(saved.script).success).toBe(true)
      await expect(
        scriptTool?.execute({ action: 'save', name: 'empty-bin', command: ['', 'x'] }, {}),
      ).rejects.toThrow(/non-empty/)

      await service.putRule({
        id: 'overdue-rule',
        name: 'Overdue',
        target: { kind: 'session', sessionId: 's' },
        trigger: { ref: { kind: 'command', command: ['fake'] } },
        drivers: [{ kind: 'once', runAt: '2026-12-14T00:00:05.000Z' }],
      })
      nowMs = Date.parse('2026-12-14T00:00:10.000Z')
      const t1 = service.tickDueRules()
      const t2 = service.tickDueRules()
      const baselineScans = listRuleCalls
      await new Promise((r) => setTimeout(r, 40))
      // Must NOT spin 0ms timers while t1 holds the claimed occurrence
      expect(listRuleCalls - baselineScans).toBeLessThan(10)
      slowGate.resolve({
        exitCode: 0,
        stdout: JSON.stringify({ action: 'noop', deactivate: true }),
        stderr: '',
        timedOut: false,
        durationMs: 1,
      })
      await Promise.all([t1, t2])
      await service.dispose()

      // AgyAcpDriver exiting immediately on session/close without replying must NOT fire onExit
      const fastExitAcp = `
        let buf = ''
        process.stdin.setEncoding('utf8')
        process.stdin.on('data', (c) => {
          buf += c
          for (const line of buf.split('\\n')) {
            if (!line.trim()) continue
            const msg = JSON.parse(line)
            if (msg.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n')
            else if (msg.method === 'session/new') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's1' } }) + '\\n')
            else if (msg.method === 'session/close') process.exit(0)
          }
          buf = ''
        })
      `
      const onExit = vi.fn()
      const driver = new AgyAcpDriver({ command: [process.execPath, '-e', fastExitAcp] })
      const handle = await driver.spawn({
        delegationId: 'fast-close',
        cwd: process.cwd(),
        onSessionId: vi.fn(),
        onTurnSettled: vi.fn(),
        onExit,
      })
      await handle.close()
      expect(onExit).not.toHaveBeenCalled()
      expect(unhandled).toHaveLength(0)
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('prevents cross-session event leakage during concurrent putRule replacement, stale post-dispatch lock, group close/spawn race, and rejected runner spin', async () => {
    const inner = new InMemoryWakeupRepository()
    let ruleWriteDelayMs = 0
    const repo = {
      listScripts: () => inner.listScripts(),
      getScript: (id: string) => inner.getScript(id),
      putScript: (r: Parameters<typeof inner.putScript>[0]) => inner.putScript(r),
      deleteScript: (id: string) => inner.deleteScript(id),
      listStreamSources: () => inner.listStreamSources(),
      getStreamSource: (id: string) => inner.getStreamSource(id),
      putStreamSource: (r: Parameters<typeof inner.putStreamSource>[0]) => inner.putStreamSource(r),
      deleteStreamSource: (id: string) => inner.deleteStreamSource(id),
      listRules: () => inner.listRules(),
      getRule: (id: string) => inner.getRule(id),
      async putRule(r: RuleRecord) {
        if (ruleWriteDelayMs > 0) await new Promise((res) => setTimeout(res, ruleWriteDelayMs))
        return inner.putRule(r)
      },
      deleteRule: (id: string) => inner.deleteRule(id),
      listStagedContexts: (k?: string) => inner.listStagedContexts(k),
      putStagedContext: (r: Parameters<typeof inner.putStagedContext>[0]) =>
        inner.putStagedContext(r),
      deleteStagedContexts: (ids: readonly string[]) => inner.deleteStagedContexts(ids),
      listDelegations: () => inner.listDelegations(),
      getDelegation: (id: string) => inner.getDelegation(id),
      putDelegation: (r: Parameters<typeof inner.putDelegation>[0]) => inner.putDelegation(r),
      deleteDelegation: (id: string) => inner.deleteDelegation(id),
    }

    const wakeups: Array<{ sessionId: string; text: string }> = []
    const dispatchGate = deferred<void>()
    let holdFirstDispatch = false
    let throwOnRunner = false
    let runnerCalls = 0
    let nowMs = Date.parse('2026-12-14T00:00:00.000Z')

    const service = new WakeupService({
      repository: repo,
      runner: {
        async run(req) {
          runnerCalls += 1
          if (throwOnRunner) {
            throw new Error('runner crashed')
          }
          const input = JSON.parse(req.stdinJson) as {
            incomingEvents?: Array<{ source?: string }>
          }
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              action: 'followup',
              prompt: `src=${input.incomingEvents?.[0]?.source ?? 'none'}`,
            }),
            stderr: '',
            timedOut: false,
            durationMs: 1,
          }
        },
      },
      streamFactory: createNoopStreamFactory(),
      dispatcher: {
        async inject() {
          return { delivered: true }
        },
        async wakeup(target, _mode, text) {
          const sessionId = target.kind === 'session' ? target.sessionId : 'new'
          if (holdFirstDispatch) {
            holdFirstDispatch = false
            await dispatchGate.promise
          }
          wakeups.push({ sessionId, text })
          return { sessionId }
        },
      },
      fs: createFakeFs(),
      clock: { now: () => nowMs },
    })

    // 1. Concurrent putRule(A -> B) + ingestContextEvent(src-a) must NOT leak to session-B
    await service.putRule({
      id: 'replace-race',
      name: 'A',
      target: { kind: 'session', sessionId: 'session-A' },
      trigger: { ref: { kind: 'command', command: ['fake'] } },
      drivers: [{ kind: 'event', source: 'src-a' }],
    })
    ruleWriteDelayMs = 25
    const replacePromise = service.putRule({
      id: 'replace-race',
      name: 'B',
      target: { kind: 'session', sessionId: 'session-B' },
      trigger: { ref: { kind: 'command', command: ['fake'] } },
      drivers: [{ kind: 'event', source: 'src-b' }],
    })
    await Promise.all([
      replacePromise,
      service.ingestContextEvent({ source: 'src-a', payload: { leak: true } }),
    ])
    expect(wakeups.filter((w) => w.sessionId === 'session-B')).toHaveLength(0)

    // 2. Old wakeup resolving after replacement must NOT reinstate awaitingTurnEndByRule on B
    ruleWriteDelayMs = 0
    holdFirstDispatch = true
    const inFlightB = service.ingestContextEvent({ source: 'src-b', payload: {} })
    await new Promise((r) => setTimeout(r, 15))
    await service.putRule({
      id: 'replace-race',
      name: 'C',
      target: { kind: 'session', sessionId: 'session-C' },
      trigger: { ref: { kind: 'command', command: ['fake'] } },
      drivers: [{ kind: 'event', source: 'src-c' }],
    })
    dispatchGate.resolve()
    await inFlightB
    await service.ingestContextEvent({ source: 'src-c', payload: {} })
    expect(wakeups.filter((w) => w.sessionId === 'session-C')).toHaveLength(1)

    // 3. Rejected runner.run() converts into normal evaluation failure & pauses on maxConsecutiveErrors: 1
    throwOnRunner = true
    runnerCalls = 0
    await service.putRule({
      id: 'fail-runner',
      name: 'Fail Runner',
      target: { kind: 'session', sessionId: 'session-C' },
      trigger: { ref: { kind: 'command', command: ['fake'] } },
      drivers: [{ kind: 'once', runAt: '2026-12-14T00:00:05.000Z' }],
      limits: { maxConsecutiveErrors: 1 },
    })
    nowMs = Date.parse('2026-12-14T00:00:10.000Z')
    await service.tickDueRules()
    expect(runnerCalls).toBe(1)
    expect(service.getRule('fail-runner')?.status).toBe('paused')
    expect(service.getRule('fail-runner')?.consecutiveErrors).toBe(1)
    throwOnRunner = false

    // 4. Concurrent last-member close and new spawn on same group keeps group rule active
    const delegation = new DelegationService({
      repository: repo,
      wakeupService: service,
      fs: createFakeFs(),
      drivers: [
        {
          harness: 'pi',
          async spawn() {
            return {
              remoteSessionId: 'r1',
              async send() {},
              async abort() {},
              async close() {},
            }
          },
        },
      ],
    })
    const first = await delegation.spawn({
      harness: 'pi',
      prompt: 'one',
      parentSessionId: 'parent',
      groupId: 'grp-race',
      notify: 'on_group_settled',
    })
    await Promise.all([
      delegation.close(first.delegationId),
      delegation.spawn({
        harness: 'pi',
        prompt: 'two',
        parentSessionId: 'parent',
        groupId: 'grp-race',
        notify: 'on_group_settled',
      }),
    ])
    expect(service.getRule(first.notifyRuleId as string)?.status).toBe('active')

    await delegation.dispose()
    await service.dispose()
  })

  it('keeps sibling tasks in the same group unblocked during slow spawn/abort/close and reaps handle.close asynchronously while dispose awaits full reaping', async () => {
    const repo = new InMemoryWakeupRepository()
    const fs = createFakeFs()
    const wakeupService = new WakeupService({
      repository: repo,
      runner: {
        async run() {
          return { exitCode: 0, stdout: '{}', stderr: '', timedOut: false, durationMs: 0 }
        },
      },
      streamFactory: createNoopStreamFactory(),
      dispatcher: {
        async inject() {
          return { delivered: false }
        },
        async wakeup() {
          return { sessionId: 'parent' }
        },
      },
      fs,
    })

    const slowSpawnGate = deferred<void>()
    const slowAbortGate = deferred<void>()
    const slowCloseGate = deferred<void>()
    let slowCloseFinished = false
    let spawnSeq = 0

    const delegation = new DelegationService({
      repository: repo,
      wakeupService,
      fs,
      drivers: [
        {
          harness: 'pi',
          async spawn(req): Promise<DelegationSessionHandle> {
            spawnSeq += 1
            const mySeq = spawnSeq
            if (mySeq === 1) {
              await slowSpawnGate.promise
            }
            return {
              remoteSessionId: `r-${mySeq}`,
              async send() {},
              async abort() {
                if (mySeq === 2) {
                  await slowAbortGate.promise
                }
              },
              async close() {
                if (mySeq === 2) {
                  await slowCloseGate.promise
                  slowCloseFinished = true
                }
                req.onExit(0, null, '')
              },
            }
          },
        },
      ],
    })

    // 1. Start slow spawn #1 in grp-parallel; sibling #2 in the SAME group must spawn & send immediately!
    const slowSpawnPromise = delegation.spawn({
      harness: 'pi',
      prompt: 'slow-1',
      parentSessionId: 'parent',
      groupId: 'grp-parallel',
      notify: 'on_group_settled',
    })
    await vi.waitFor(() => expect(spawnSeq).toBe(1))

    const fastSibling = await delegation.spawn({
      harness: 'pi',
      prompt: 'fast-2',
      parentSessionId: 'parent',
      groupId: 'grp-parallel',
      notify: 'on_group_settled',
    })
    expect(fastSibling.status).toBe('running')

    // 2. While fastSibling (#2) is stuck in slow abort(), sibling #3 in the SAME group spawns & sends cleanly!
    const slowAbortPromise = delegation.abort(fastSibling.delegationId)
    const fastSibling3 = await delegation.spawn({
      harness: 'pi',
      prompt: 'fast-3',
      parentSessionId: 'parent',
      groupId: 'grp-parallel',
      notify: 'on_group_settled',
    })
    expect(fastSibling3.status).toBe('running')

    // 3. Closing #2 returns in milliseconds even though its handle.close() is held on slowCloseGate!
    const closeStart = Date.now()
    const closed2 = await delegation.close(fastSibling.delegationId)
    const closeElapsedMs = Date.now() - closeStart
    expect(closed2.status).toBe('closed')
    expect(closeElapsedMs).toBeLessThan(150)
    expect(slowCloseFinished).toBe(false)

    // Sibling #3 can still send while #2 is being reaped asynchronously
    const sent3 = await delegation.send({
      delegationId: fastSibling3.delegationId,
      message: 'followup while sibling reaping',
    })
    expect(sent3.turnIndex).toBe(2)

    // Release spawn #1 and abort #2
    slowSpawnGate.resolve()
    slowAbortGate.resolve()
    await slowSpawnPromise
    await slowAbortPromise

    // 4. dispose() MUST await pending async reaps so zero orphan subprocesses survive teardown
    let disposeDone = false
    const disposePromise = delegation.dispose().then(() => {
      disposeDone = true
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(disposeDone).toBe(false)
    slowCloseGate.resolve()
    await disposePromise
    expect(slowCloseFinished).toBe(true)
    expect(disposeDone).toBe(true)

    await wakeupService.dispose()
  })

  it('keeps harnessToolMetadata strictly within DSH-supported JSON Schema keys', () => {
    const allowedKeys = new Set([
      'type',
      'oneOf',
      'properties',
      'required',
      'additionalProperties',
      'items',
      'enum',
      'const',
      'description',
      'title',
      'default',
      'examples',
    ])
    const visit = (node: Record<string, unknown>, path: string) => {
      for (const key of Object.keys(node)) {
        expect(allowedKeys.has(key), `disallowed JSON Schema key "${key}" at ${path}`).toBe(true)
      }
      if (node.properties && typeof node.properties === 'object') {
        for (const [prop, child] of Object.entries(node.properties as Record<string, unknown>)) {
          visit(child as Record<string, unknown>, `${path}.properties.${prop}`)
        }
      }
      if (node.items && typeof node.items === 'object') {
        visit(node.items as Record<string, unknown>, `${path}.items`)
      }
      if (Array.isArray(node.oneOf)) {
        for (let idx = 0; idx < node.oneOf.length; idx++) {
          visit(node.oneOf[idx] as Record<string, unknown>, `${path}.oneOf[${idx}]`)
        }
      }
    }
    for (const tool of harnessToolMetadata) {
      visit(tool.parameters as unknown as Record<string, unknown>, tool.name)
    }
  })
})
