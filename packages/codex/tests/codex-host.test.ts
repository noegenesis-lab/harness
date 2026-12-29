import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DelegationDriverSpawnRequest } from '@noegenesis/harness-core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { startCodexHost } from '../src/index.js'

let dir: string
let host: Awaited<ReturnType<typeof startCodexHost>>
const enqueue = vi.fn(async (_threadId: string, _text: string) => {})

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'noema-codex-'))
  enqueue.mockReset()
  enqueue.mockImplementation(async () => {})
  host = await startCodexHost({ dataDir: dir, enqueue })
})

afterEach(async () => {
  await host.stop()
  await rm(dir, { recursive: true, force: true })
})

function call(
  name: string,
  args: Record<string, unknown>,
  meta?: { threadId?: string; 'x-codex-turn-metadata'?: { thread_id?: string } },
) {
  return host.handleMessage({
    id: 1,
    method: 'tools/call',
    params: { name, arguments: args, _meta: meta ?? {} },
  })
}

function rule(action: string, driver = 'event') {
  return {
    name: action,
    trigger: {
      ref: {
        kind: 'command',
        command: [
          process.execPath,
          '-e',
          'console.log(JSON.stringify({action: process.argv[1],prompt: "from script"}))',
          action,
        ],
      },
    },
    drivers: [driver === 'event' ? { kind: driver, source: action } : { kind: driver }],
  }
}

describe('@noegenesis/harness-codex host', () => {
  it('advertises all 9 tools, validates inputs, and routes each call by thread metadata', async () => {
    expect(await host.handleMessage({ method: 'notifications/initialized' })).toBeNull()
    expect(await host.handleMessage({ id: 0, method: 'server/discover' })).toMatchObject({
      error: { code: -32601 },
    })
    expect(
      await host.handleMessage({ id: 2, method: 'tools/call', params: { name: '' } }),
    ).toMatchObject({
      error: { code: -32602 },
    })

    const list = await host.handleMessage({ id: 1, method: 'tools/list' })
    expect(list).toMatchObject({ result: { tools: { length: 9 } } })

    const manageListResp = (await call('delegate_manage', { action: 'list' })) as {
      result?: { content?: Array<{ text?: string }> }
    }
    const manageListText = manageListResp.result?.content?.[0]?.text ?? ''
    expect(manageListText).toContain('codex')
    expect(manageListText).toBe(JSON.stringify(JSON.parse(manageListText)))
    expect(manageListText).not.toContain('\n  ')

    await call('wakeup_rule_put', rule('followup'), { threadId: 'first' })
    // Empty threadId should fall back cleanly to x-codex-turn-metadata.thread_id
    await call('wakeup_rule_put', rule('steer'), {
      threadId: '   ',
      'x-codex-turn-metadata': { thread_id: 'second' },
    })
    expect(await call('wakeup_rule_put', rule('inject'))).toMatchObject({
      result: { isError: true },
    })
    expect(
      await call(
        'wakeup_rule_put',
        { ...rule('noop'), target: { kind: 'new' } },
        { threadId: 'second' },
      ),
    ).toMatchObject({ result: { isError: true } })

    await host.service.ingestContextEvent({ source: 'unknown', payload: { action: 'followup' } })
    expect(enqueue).not.toHaveBeenCalled()

    for (const source of ['followup', 'steer']) {
      await host.service.ingestContextEvent({ source, payload: {} })
    }
    expect(enqueue.mock.calls).toEqual([
      ['first', expect.stringContaining('from script')],
      ['second', expect.stringContaining('action=steer')],
    ])
  })

  it('persists non-waking injections until UserPromptSubmit and merges them into idle wakeups', async () => {
    await call('wakeup_rule_put', rule('inject'), { threadId: 'one' })
    await host.service.ingestContextEvent({ source: 'inject', payload: {} })
    await host.stop()
    host = await startCodexHost({ dataDir: dir, enqueue })

    const submit = (session_id: string) =>
      host.hook({ hook_event_name: 'UserPromptSubmit', session_id })
    expect(await submit('two')).toEqual({})
    const [first, duplicate] = await Promise.all([submit('one'), submit('one')])
    expect(first).toMatchObject({
      hookSpecificOutput: { additionalContext: expect.stringContaining('from script') },
    })
    expect(duplicate).toEqual({})
    expect(await submit('one')).toEqual({})
    expect(enqueue).not.toHaveBeenCalled()

    // Idle inject followed by followup: should merge into wakeup and restore if enqueue fails
    await call('wakeup_rule_put', rule('followup'), { threadId: 'one' })
    await host.service.ingestContextEvent({ source: 'inject', payload: {} })
    enqueue.mockRejectedValueOnce(new Error('temporary queue failure'))
    await host.service.ingestContextEvent({ source: 'followup', payload: {} })
    // Context was restored on failure and delivered on next UserPromptSubmit
    expect(await submit('one')).toMatchObject({
      hookSpecificOutput: { additionalContext: expect.stringContaining('from script') },
    })
  })

  it('continues on Stop only for a matching wake decision and avoids recursive continuation', async () => {
    const stop = { hook_event_name: 'Stop', session_id: 'one' }
    await call('wakeup_rule_put', rule('noop', 'turn_end'), { threadId: 'one' })
    expect(await host.hook(stop)).toEqual({})
    await call('wakeup_rule_put', rule('followup', 'turn_end'), { threadId: 'one' })
    expect(await host.hook({ ...stop, session_id: 'two' })).toEqual({})
    expect(await host.hook(stop)).toMatchObject({
      decision: 'block',
      reason: expect.stringContaining('from script'),
    })
    expect(await host.hook({ ...stop, stop_hook_active: true })).toEqual({})
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('routes child results via the persisted notify rule and cold-resumes via delegate_send', async () => {
    await host.stop()
    let child: DelegationDriverSpawnRequest | undefined
    const open = () =>
      startCodexHost({
        dataDir: dir,
        enqueue,
        drivers: [
          {
            harness: 'codex',
            async spawn(request) {
              child = request
              return {
                remoteSessionId: 'child',
                async send() {},
                async abort() {},
                async close() {},
              }
            },
          },
        ],
      })
    host = await open()
    await call('delegate_spawn', { harness: 'codex', prompt: 'review' }, { threadId: 'parent' })
    expect(enqueue).not.toHaveBeenCalled()
    child?.onTurnSettled({ ok: true, text: 'reviewed' })
    await vi.waitFor(() =>
      expect(enqueue).toHaveBeenCalledWith('parent', expect.stringContaining('reviewed')),
    )
    const delegationId = child?.delegationId
    await host.stop()
    host = await open()
    await call('delegate_send', { delegationId, message: 'more' }, { threadId: 'parent' })
    expect(child?.resumeSessionId).toBe('child')
  })
})
