import { describe, expect, it } from 'vitest'
import { evaluateBuiltinTrigger } from '../src/domain/builtin-triggers.js'
import { composeWakeupMessage } from '../src/domain/context-composer.js'
import { parseContextProviderOutput, parseScriptDecision } from '../src/domain/decision.js'
import {
  checkPreEvaluationGuards,
  checkWakeupActionGuards,
  pruneWakeupTimestamps,
  shouldPauseOnError,
} from '../src/domain/guards.js'
import { matchesEventSource } from '../src/domain/matching.js'
import {
  computeNextRunAt,
  nextCronOccurrence,
  parseCronExpression,
} from '../src/domain/schedule.js'
import {
  parseRuleDriver,
  parseRuleLimits,
  ruleRecordValidator,
  scriptRecordValidator,
  stagedContextRecordValidator,
  streamSourceRecordValidator,
} from '../src/domain/schema.js'
import { DEFAULT_DELEGATION_NOTIFY_PREVIEW_CHARS, type RuleRecord } from '../src/domain/types.js'

function makeRule(overrides: Partial<RuleRecord> = {}): RuleRecord {
  return {
    id: 'rule-1',
    name: 'QQ watcher',
    status: 'active',
    target: { kind: 'session', sessionId: 'sess-1' },
    trigger: { ref: { kind: 'path', path: '/tmp/rule.mjs' } },
    drivers: [{ kind: 'interval', intervalMs: 60_000 }],
    state: {},
    wakeupTimestamps: [],
    consecutiveErrors: 0,
    createdAt: '2026-12-02T00:00:00.000Z',
    updatedAt: '2026-12-02T00:00:00.000Z',
    ...overrides,
  }
}

describe('domain/decision', () => {
  it('treats empty stdout with exit code 0 as noop', () => {
    const res = parseScriptDecision('   \n', 0, '')
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.decision.action).toBe('noop')
      expect(res.decision.flushStagedContext).toBe(true)
      expect(res.decision.deactivate).toBe(false)
    }
  })

  it('parses full followup decision with nextState, invokeContexts, and nextRunAfterMs', () => {
    const stdout = JSON.stringify({
      action: 'followup',
      prompt: 'Important email arrived',
      context: [{ title: 'Summary', content: '2 unread alerts' }],
      invokeContexts: [{ script: 'himalaya-read', params: { ids: ['m1'] } }],
      nextState: { seenIds: ['m1'] },
      nextRunAfterMs: 15_000,
      deactivate: false,
    })
    const res = parseScriptDecision(stdout, 0, 'debug stderr')
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.decision.action).toBe('followup')
      expect(res.decision.prompt).toBe('Important email arrived')
      expect(res.decision.context).toEqual([{ title: 'Summary', content: '2 unread alerts' }])
      expect(res.decision.invokeContexts).toEqual([
        { script: 'himalaya-read', params: { ids: ['m1'] } },
      ])
      expect(res.decision.nextState).toEqual({ seenIds: ['m1'] })
      expect(res.decision.nextRunAfterMs).toBe(15_000)
      expect(res.stderrPreview).toBe('debug stderr')
    }
  })

  it('never wakes on non-zero exit code or malformed JSON', () => {
    const failedExit = parseScriptDecision('{"action":"followup"}', 1, 'boom')
    expect(failedExit.ok).toBe(false)

    const badJson = parseScriptDecision('not json', 0, '')
    expect(badJson.ok).toBe(false)
  })

  it('accepts both JSON and raw text from context provider scripts', () => {
    const raw = parseContextProviderOutput('Subject: Alert\nBody: Disk full', 0, '', 'Mail')
    expect(raw.ok).toBe(true)
    if (raw.ok) {
      expect(raw.blocks).toEqual([{ title: 'Mail', content: 'Subject: Alert\nBody: Disk full' }])
    }

    const structured = parseContextProviderOutput(
      JSON.stringify({ context: [{ title: 'QQ', content: 'Alice: deploy now' }] }),
      0,
      '',
    )
    expect(structured.ok).toBe(true)
    if (structured.ok) {
      expect(structured.blocks).toEqual([{ title: 'QQ', content: 'Alice: deploy now' }])
    }
  })
})

describe('domain/schedule', () => {
  it('computes next cron occurrence accurately', () => {
    const base = new Date(2026, 11, 2, 10, 14, 30, 0).getTime()
    const next = nextCronOccurrence('*/15 * * * *', base)
    const nextDate = new Date(next)
    expect(nextDate.getHours()).toBe(10)
    expect(nextDate.getMinutes()).toBe(15)
  })

  it('prefers script dynamic nextRunAfterMs over static drivers', () => {
    const now = Date.parse('2026-12-02T08:00:00.000Z')
    const next = computeNextRunAt([{ kind: 'interval', intervalMs: 60_000 }], now, 5_000)
    expect(next).toBe('2026-12-02T08:00:05.000Z')
  })

  it('rejects malformed cron fields and invalid driver/limit schemas upfront', () => {
    expect(() => parseCronExpression('5abc * * * *')).toThrow()
    expect(() => parseCronExpression('*/2/3 * * * *')).toThrow()
    expect(() => parseCronExpression('1-5-9 * * * *')).toThrow()
    expect(() => parseRuleDriver({ kind: 'cron', expression: 'invalid cron' })).toThrow()
    expect(() => parseRuleDriver({ kind: 'once', runAt: 'not-a-date' })).toThrow()
    expect(() => parseRuleLimits({ cooldownMs: '60000' })).toThrow()
    expect(() => parseRuleLimits({ ttlAt: 'not-a-date' })).toThrow()
  })
})

describe('domain/matching', () => {
  it('supports exact, prefix wildcard, and global wildcard source matching', () => {
    expect(matchesEventSource('*', 'anything')).toBe(true)
    expect(matchesEventSource('qq:*', 'qq:group:123')).toBe(true)
    expect(matchesEventSource('qq:*', 'mail:inbox')).toBe(false)
    expect(matchesEventSource('qq-main', 'qq-main')).toBe(true)
    expect(matchesEventSource('qq-main', 'qq-main-2')).toBe(false)
  })
})

describe('domain/guards', () => {
  it('allows unconstrained execution by default (maximum agent freedom)', () => {
    const now = Date.parse('2026-12-02T08:00:00.000Z')
    const rule = makeRule({
      wakeupTimestamps: Array.from({ length: 50 }, () => '2026-12-02T07:59:59.000Z'),
    })
    expect(checkPreEvaluationGuards(rule, now, {}, false).allowed).toBe(true)
    expect(checkWakeupActionGuards(rule, 'followup', now).allowed).toBe(true)
    expect(shouldPauseOnError(rule, 99)).toBe(false)
  })

  it('enforces global pause and optional rule-declared limits when explicitly set', () => {
    const now = Date.parse('2026-12-02T08:00:00.000Z')
    const rule = makeRule({
      wakeupTimestamps: ['2026-12-02T07:59:30.000Z'],
      limits: { cooldownMs: 60_000, maxWakeupsPerHour: 1, maxConsecutiveErrors: 3 },
    })

    expect(checkPreEvaluationGuards(rule, now, { paused: true }, false)).toEqual({
      allowed: false,
      reason: 'plugin_paused',
    })
    expect(checkWakeupActionGuards(rule, 'followup', now)).toEqual({
      allowed: false,
      reason: 'cooldown',
    })
    // Non-waking actions are never blocked by wakeup cooldown
    expect(checkWakeupActionGuards(rule, 'stage', now).allowed).toBe(true)
    expect(shouldPauseOnError(rule, 3)).toBe(true)
  })

  it('enforces cooldownMs longer than 1 hour without premature timestamp pruning', () => {
    const wakeupAt = '2026-12-02T06:00:00.000Z'
    const ninetyMinutesLater = Date.parse('2026-12-02T07:30:00.000Z')
    const threeHoursLater = Date.parse('2026-12-02T09:00:00.000Z')
    const twoHourCooldownMs = 2 * 3_600_000
    const rule = makeRule({
      wakeupTimestamps: [wakeupAt],
      limits: { cooldownMs: twoHourCooldownMs },
    })

    expect(
      pruneWakeupTimestamps(rule.wakeupTimestamps, ninetyMinutesLater, twoHourCooldownMs),
    ).toEqual([wakeupAt])
    expect(checkWakeupActionGuards(rule, 'followup', ninetyMinutesLater)).toEqual({
      allowed: false,
      reason: 'cooldown',
    })
    expect(checkWakeupActionGuards(rule, 'followup', threeHoursLater).allowed).toBe(true)
  })
})

describe('domain/context-composer & schema', () => {
  it('composes wakeup message with prompt, blocks, and staged contexts', () => {
    const text = composeWakeupMessage({
      ruleId: 'r1',
      ruleName: 'Mail Watcher',
      triggerKind: 'timer',
      firedAt: '2026-12-02T08:00:00.000Z',
      action: 'followup',
      prompt: 'Review urgent mail',
      contextBlocks: [{ title: 'Email #42', content: 'Please approve release' }],
      stagedContexts: [
        {
          id: 's1',
          scopeKey: 'session:sess-1',
          ruleId: 'r-qq',
          ruleName: 'QQ Digest',
          title: 'Group Chat',
          content: 'Bob mentioned release checklist',
          createdAt: '2026-12-02T07:50:00.000Z',
        },
      ],
    })
    expect(text).toContain('[AUTONOMOUS WAKEUP | action=followup]')
    expect(text).toContain('Review urgent mail')
    expect(text).toContain('### Email #42')
    expect(text).toContain('### Staged Context')
    expect(text).toContain('Bob mentioned release checklist')
  })

  it('validates storageDomain records with parse and safeParse', () => {
    const script = scriptRecordValidator.parse({
      id: 'qq-filter',
      name: 'QQ Filter',
      kind: 'trigger',
      source: { kind: 'path', path: '/custom/qq-filter.mjs' },
      createdAt: '2026-12-02T00:00:00.000Z',
      updatedAt: '2026-12-02T00:00:00.000Z',
    })
    expect(script.id).toBe('qq-filter')

    const stream = streamSourceRecordValidator.parse({
      id: 'qq-main',
      name: 'QQ Main Stream',
      command: ['qq-cli', 'event', 'watch', '--continuous'],
      parseMode: 'ndjson',
      enabled: true,
      createdAt: '2026-12-02T00:00:00.000Z',
      updatedAt: '2026-12-02T00:00:00.000Z',
    })
    expect(stream.parseMode).toBe('ndjson')

    expect(ruleRecordValidator.safeParse(makeRule()).success).toBe(true)
    expect(
      stagedContextRecordValidator.safeParse({
        id: 'st-1',
        scopeKey: 'session:s1',
        ruleId: 'r1',
        ruleName: 'R1',
        content: 'hello',
        createdAt: '2026-12-02T00:00:00.000Z',
      }).success,
    ).toBe(true)
  })
})

describe('domain/builtin-triggers delegation_notify envelope caps', () => {
  it('caps on_turn inline preview to DEFAULT_DELEGATION_NOTIFY_PREVIEW_CHARS with read_output hint and preserves short outputs verbatim', () => {
    const longOutput = 'A'.repeat(1_200)
    const longDecision = evaluateBuiltinTrigger('delegation_notify', {
      ruleId: 'r-on-turn',
      ruleName: 'notify',
      sessionId: 'sess-1',
      now: '2026-12-17T00:00:00.000Z',
      triggerKind: 'event',
      params: { mode: 'on_turn', delegationId: 'del-1' },
      state: {},
      stagedContextCount: 0,
      incomingEvents: [
        {
          source: 'delegation:del-1',
          type: 'turn_settled',
          occurredAt: '2026-12-17T00:00:00.000Z',
          payload: {
            delegationId: 'del-1',
            harness: 'pi',
            status: 'idle',
            turnIndex: 2,
            ok: true,
            outputPreview: longOutput,
            outputFilePath: '/tmp/delegations/del-1/turn-2.txt',
          },
        },
      ],
    })

    expect(longDecision.action).toBe('followup')
    const content = longDecision.context?.[0]?.content ?? ''
    expect(content).toContain('fullOutputPath: /tmp/delegations/del-1/turn-2.txt')
    expect(content).toContain('A'.repeat(DEFAULT_DELEGATION_NOTIFY_PREVIEW_CHARS))
    expect(content).not.toContain('A'.repeat(DEFAULT_DELEGATION_NOTIFY_PREVIEW_CHARS + 1))
    expect(content).toContain('delegate_manage(action: "read_output"')
    expect(content).toContain('del-1')
    expect(content).toContain('turnIndex: 2')

    const shortDecision = evaluateBuiltinTrigger('delegation_notify', {
      ruleId: 'r-on-turn',
      ruleName: 'notify',
      sessionId: 'sess-1',
      now: '2026-12-17T00:00:00.000Z',
      triggerKind: 'event',
      params: { mode: 'on_turn', delegationId: 'del-1' },
      state: {},
      stagedContextCount: 0,
      incomingEvents: [
        {
          source: 'delegation:del-1',
          type: 'turn_settled',
          occurredAt: '2026-12-17T00:00:00.000Z',
          payload: {
            delegationId: 'del-1',
            harness: 'pi',
            status: 'idle',
            turnIndex: 1,
            ok: true,
            outputPreview: 'short verbatim reply',
          },
        },
      ],
    })
    const shortContent = shortDecision.context?.[0]?.content ?? ''
    expect(shortContent).toContain('short verbatim reply')
    expect(shortContent).not.toContain('truncated')
  })

  it('caps on_group_settled member preview to 400 chars with read_output hint', () => {
    const decision = evaluateBuiltinTrigger('delegation_notify', {
      ruleId: 'r-grp',
      ruleName: 'group notify',
      sessionId: 'sess-1',
      now: '2026-12-17T00:00:00.000Z',
      triggerKind: 'event',
      params: { mode: 'on_group_settled', groupId: 'g1', parentSessionId: 'sess-1' },
      state: {},
      stagedContextCount: 0,
      incomingEvents: [
        {
          source: 'delegation:del-g1',
          type: 'turn_settled',
          occurredAt: '2026-12-17T00:00:00.000Z',
          payload: {
            delegationId: 'del-g1',
            parentSessionId: 'sess-1',
            groupId: 'g1',
            harness: 'codex',
            status: 'idle',
            turnIndex: 1,
            ok: true,
            outputPreview: 'B'.repeat(550),
            groupSummary: {
              total: 1,
              starting: 0,
              running: 0,
              idle: 1,
              closed: 0,
              cancelled: 0,
              failed: 0,
            },
          },
        },
      ],
    })

    expect(decision.action).toBe('followup')
    const content = decision.context?.[0]?.content ?? ''
    expect(content).toContain('B'.repeat(400))
    expect(content).not.toContain('B'.repeat(401))
    expect(content).toContain('truncated 150 chars')
    expect(content).toContain('delegate_manage(action: "read_output"')
  })
})
