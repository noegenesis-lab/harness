import { describe, expect, it } from 'vitest'
import { composeWakeupMessage } from '../../src/domain/context-composer.ts'
import { parseContextProviderOutput, parseScriptDecision } from '../../src/domain/decision.ts'
import {
  checkPreEvaluationGuards,
  checkWakeupActionGuards,
  shouldPauseOnError,
} from '../../src/domain/guards.ts'
import { matchesEventSource } from '../../src/domain/matching.ts'
import { computeNextRunAt, nextCronOccurrence } from '../../src/domain/schedule.ts'
import {
  ruleRecordValidator,
  scriptRecordValidator,
  stagedContextRecordValidator,
  streamSourceRecordValidator,
} from '../../src/domain/schema.ts'
import type { RuleRecord } from '../../src/domain/types.ts'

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
