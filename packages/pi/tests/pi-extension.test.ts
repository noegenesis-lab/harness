import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mountPiExtension } from '../src/pi-extension.js'
import type {
  PiCustomMessage,
  PiExtensionAPI,
  PiExtensionContext,
  PiSendMessageOptions,
  PiSendUserMessageOptions,
  PiToolDefinition,
} from '../src/pi-host-types.js'

function createMockPiApi() {
  const tools = new Map<string, PiToolDefinition>()
  const messages: Array<{ message: PiCustomMessage; options?: PiSendMessageOptions }> = []
  const userMessages: Array<{ content: string; options?: PiSendUserMessageOptions }> = []
  const handlers = new Map<
    string,
    Array<(event: unknown, ctx?: PiExtensionContext) => void | Promise<void>>
  >()

  const api: PiExtensionAPI = {
    registerTool(def) {
      tools.set(def.name, def)
    },
    sendMessage(message, options) {
      messages.push({ message, ...(options === undefined ? {} : { options }) })
    },
    sendUserMessage(content, options) {
      userMessages.push({ content, ...(options === undefined ? {} : { options }) })
    },
    on(event, handler) {
      const list = handlers.get(event) ?? []
      list.push(handler)
      handlers.set(event, list)
    },
  }

  async function emit(event: string, payload: unknown, ctx?: PiExtensionContext) {
    for (const fn of handlers.get(event) ?? []) {
      await fn(payload, ctx)
    }
  }

  return { api, tools, messages, userMessages, emit }
}

describe('@noegenesis/harness-pi extension', () => {
  let workDir: string

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), 'noema-pi-test-'))
  })

  afterEach(async () => {
    await rm(workDir, { recursive: true, force: true })
  })

  it('registers all 9 tools, maps inject/followup/steer to Pi primitives, handles agent_end and persists across reload', async () => {
    const stateFilePath = join(workDir, 'pi-wakeup-state.json')
    const scriptsDir = join(workDir, 'scripts')
    const mock = createMockPiApi()

    const handle = mountPiExtension(mock.api, {
      stateFilePath,
      defaultScriptsDir: scriptsDir,
      defaultSessionId: 'pi-main',
    })
    const service = await handle.ready

    expect(mock.tools.size).toBe(9)
    expect(mock.tools.has('delegate_spawn')).toBe(true)
    expect(mock.tools.has('delegate_send')).toBe(true)
    expect(mock.tools.has('delegate_manage')).toBe(true)

    // Save a reusable script via the registered Pi tool
    const scriptTool = mock.tools.get('wakeup_script_manage')
    expect(scriptTool).toBeDefined()
    await scriptTool?.execute(
      'call-1',
      {
        action: 'save',
        id: 'pi-router',
        name: 'Pi Router',
        kind: 'trigger',
        content: `
          const raw = await new Promise((r) => { let s = ''; process.stdin.on('data', c => s += c); process.stdin.on('end', () => r(s)); });
          const input = JSON.parse(raw);
          const ev = (input.incomingEvents ?? [])[0];
          const mode = ev?.payload?.mode ?? 'noop';
          const count = (input.state.count ?? 0) + 1;
          if (mode === 'stage') {
            process.stdout.write(JSON.stringify({ action: 'stage', context: 'Queued note #' + count, nextState: { count } }));
          } else if (mode === 'inject') {
            process.stdout.write(JSON.stringify({ action: 'inject', context: 'Silent inject #' + count, nextState: { count } }));
          } else if (mode === 'followup') {
            process.stdout.write(JSON.stringify({ action: 'followup', prompt: 'Followup #' + count, nextState: { count } }));
          } else if (mode === 'steer') {
            process.stdout.write(JSON.stringify({ action: 'steer', prompt: 'Urgent steer #' + count, nextState: { count } }));
          } else {
            process.stdout.write(JSON.stringify({ action: 'noop', nextState: { count } }));
          }
        `,
      },
      undefined,
      undefined,
      { sessionId: 'pi-main' },
    )

    const ruleTool = mock.tools.get('wakeup_rule_put')
    expect(ruleTool).toBeDefined()
    const putResult = await ruleTool?.execute(
      'call-2',
      {
        id: 'pi-watch',
        name: 'Pi Watch',
        trigger: { ref: { kind: 'id', id: 'pi-router' } },
        drivers: [{ kind: 'event', source: 'ext' }],
      },
      undefined,
      undefined,
      { sessionId: 'pi-main' },
    )
    const putText = putResult?.content[0]?.text ?? ''
    expect(putText).toBe(JSON.stringify(putResult?.details))
    expect(putText).not.toContain('\n  ')

    // 1. Stage -> zero messages, zero user wakeups
    await service.ingestContextEvent({ source: 'ext', payload: { mode: 'stage' } })
    expect(mock.messages).toHaveLength(0)
    expect(mock.userMessages).toHaveLength(0)

    // 2. Inject -> pi.sendMessage with triggerTurn: false (NO user wakeup!)
    await service.ingestContextEvent({ source: 'ext', payload: { mode: 'inject' } })
    expect(mock.messages).toHaveLength(1)
    expect(mock.messages[0]?.options?.triggerTurn).toBe(false)
    expect(mock.messages[0]?.message.content).toContain('Silent inject #2')
    expect(mock.userMessages).toHaveLength(0)

    // 3. Followup -> pi.sendUserMessage with deliverAs: 'followUp', flushing staged context!
    await service.ingestContextEvent({ source: 'ext', payload: { mode: 'followup' } })
    expect(mock.userMessages).toHaveLength(1)
    expect(mock.userMessages[0]?.options?.deliverAs).toBe('followUp')
    expect(mock.userMessages[0]?.content).toContain('Followup #3')
    expect(mock.userMessages[0]?.content).toContain('Queued note #1')

    // 4. Steer -> pi.sendUserMessage with deliverAs: 'steer' (bypasses turn_end reentry lock!)
    await service.ingestContextEvent({ source: 'ext', payload: { mode: 'steer' } })
    expect(mock.userMessages).toHaveLength(2)
    expect(mock.userMessages[1]?.options?.deliverAs).toBe('steer')
    expect(mock.userMessages[1]?.content).toContain('Urgent steer #4')

    // Release reentry via agent_end and shut down gracefully
    await mock.emit('agent_end', { messages: [] }, { sessionId: 'pi-main' })
    await mock.emit('session_shutdown', { reason: 'quit' })

    // 5. Reload extension over the same JSON state file -> persisted rule & state survive!
    const mock2 = createMockPiApi()
    const reloaded = await mountPiExtension(mock2.api, {
      stateFilePath,
      defaultScriptsDir: scriptsDir,
      defaultSessionId: 'pi-main',
    }).ready
    expect(reloaded.getRule('pi-watch')?.state).toEqual({ count: 4 })
    await mock2.emit('session_shutdown', { reason: 'quit' })
  })

  it('tracks session_start/session_switch and isolates rules from cross-posting into another session', async () => {
    const stateFilePath = join(workDir, 'pi-routing.json')
    const scriptsDir = join(workDir, 'scripts')
    const mock = createMockPiApi()

    const service = await mountPiExtension(mock.api, {
      stateFilePath,
      defaultScriptsDir: scriptsDir,
      defaultSessionId: 'pi-default',
    }).ready

    await mock.emit('session_start', {}, { sessionId: 'sess-A' })

    await service.saveScript({
      id: 'router-script',
      name: 'Router',
      kind: 'trigger',
      content: `
        const raw = await new Promise((r) => { let s = ''; process.stdin.on('data', c => s += c); process.stdin.on('end', () => r(s)); });
        const input = JSON.parse(raw);
        const mode = input.incomingEvents?.[0]?.payload?.mode ?? 'followup';
        process.stdout.write(JSON.stringify({ action: mode, context: 'For sess-A', prompt: 'Wake sess-A' }));
      `,
    })

    await service.putRule({
      id: 'rule-a',
      name: 'Rule A',
      target: { kind: 'session', sessionId: 'sess-A' },
      trigger: { ref: { kind: 'id', id: 'router-script' } },
      drivers: [{ kind: 'event', source: 'ext' }],
    })

    // Switch Pi to a different session B
    await mock.emit('session_switch', {}, { sessionId: 'sess-B' })

    // Inject for sess-A while sess-B is active must degrade to stage (NOT leak into sess-B)
    await service.ingestContextEvent({ source: 'ext', payload: { mode: 'inject' } })
    expect(mock.messages).toHaveLength(0)
    expect(service.getRule('rule-a')?.stagedContextCount).toBe(1)

    // Followup for sess-A while sess-B is active must NOT wake sess-B
    await service.ingestContextEvent({ source: 'ext', payload: { mode: 'followup' } })
    expect(mock.userMessages).toHaveLength(0)
    expect(service.getRule('rule-a')?.lastEvaluation?.ok).toBe(false)

    // Switching back to sess-A delivers normally with the staged context!
    await mock.emit('session_switch', {}, { sessionId: 'sess-A' })
    await service.ingestContextEvent({ source: 'ext', payload: { mode: 'followup' } })
    expect(mock.userMessages).toHaveLength(1)
    expect(mock.userMessages[0]?.content).toContain('Wake sess-A')
    expect(mock.userMessages[0]?.content).toContain('For sess-A')

    await mock.emit('session_shutdown', { reason: 'quit' })
  })
})
