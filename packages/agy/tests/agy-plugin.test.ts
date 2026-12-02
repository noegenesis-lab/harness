import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentApiClient } from '../src/agy-dispatcher.js'
import { startAgySidecar } from '../src/daemon.js'
import { runPreInvocationHook, runStopHook } from '../src/hooks.js'
import { AgyMcpHandler } from '../src/mcp-server.js'

function createMockAgentApi() {
  const sentMessages: Array<{ conversationId: string; prompt: string }> = []
  const createdConversations: Array<{ prompt: string; conversationId: string }> = []
  const client: AgentApiClient = {
    async sendMessage(conversationId, prompt) {
      sentMessages.push({ conversationId, prompt })
    },
    async newConversation(prompt) {
      const conversationId = `conv-new-${createdConversations.length + 1}`
      createdConversations.push({ prompt, conversationId })
      return { conversationId }
    },
  }
  return { client, sentMessages, createdConversations }
}

describe('@noegenesis/harness-agy Sidecar + MCP + Hooks integration', () => {
  let workDir: string

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), 'noema-agy-test-'))
  })

  afterEach(async () => {
    await rm(workDir, { recursive: true, force: true })
  })

  it('routes MCP tools, PreInvocation injectSteps, Stop continuations, and agentapi followups over local IPC', async () => {
    const paths = {
      dataDir: workDir,
      stateFilePath: join(workDir, 'state.json'),
      scriptsDir: join(workDir, 'scripts'),
      socketPath: join(workDir, 'wakeup.sock'),
    }
    const mockApi = createMockAgentApi()
    const sidecar = await startAgySidecar({ paths, agentApi: mockApi.client })
    const directIpc = sidecar.ipc.createDirectClient()

    const mcp = new AgyMcpHandler({
      paths,
      ipcClient: directIpc,
      defaultSessionId: 'conv-main',
    })

    // 1. MCP initialize & tools/list
    const initResp = await mcp.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05' },
    })
    const initResult = initResp?.result as { serverInfo?: { name?: string } } | undefined
    expect(initResult?.serverInfo?.name).toBe('@noegenesis/harness-agy')

    const listResp = await mcp.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    const listResult = listResp?.result as { tools?: Array<{ name: string }> } | undefined
    expect(listResult?.tools).toHaveLength(6)

    // 2. Register script & event rule through MCP tools/call
    await mcp.handleMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'wakeup_script_manage',
        arguments: {
          action: 'save',
          id: 'agy-router',
          name: 'Agy Router',
          kind: 'trigger',
          content: `
            const raw = await new Promise((r) => { let s = ''; process.stdin.on('data', c => s += c); process.stdin.on('end', () => r(s)); });
            const input = JSON.parse(raw);
            const ev = (input.incomingEvents ?? [])[0];
            const mode = ev?.payload?.mode ?? (input.triggerKind === 'turn_end' ? 'turn_end_cont' : 'noop');
            if (mode === 'stage') {
              process.stdout.write(JSON.stringify({ action: 'stage', context: 'Staged QQ digest' }));
            } else if (mode === 'inject') {
              process.stdout.write(JSON.stringify({ action: 'inject', context: 'Pre-step FYI note' }));
            } else if (mode === 'followup') {
              process.stdout.write(JSON.stringify({ action: 'followup', prompt: 'Urgent incident!' }));
            } else if (mode === 'turn_end_cont') {
              const step = (input.state.step ?? 0) + 1;
              if (step === 1) {
                process.stdout.write(JSON.stringify({ action: 'followup', prompt: 'Continue fixing tests', nextState: { step } }));
              } else {
                process.stdout.write(JSON.stringify({ action: 'noop', deactivate: true, nextState: { step } }));
              }
            } else {
              process.stdout.write(JSON.stringify({ action: 'noop' }));
            }
          `,
        },
      },
    })

    await mcp.handleMessage({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'wakeup_rule_put',
        arguments: {
          id: 'agy-event-rule',
          name: 'Agy Event Rule',
          trigger: { ref: { kind: 'id', id: 'agy-router' } },
          drivers: [{ kind: 'event', source: 'qq:*' }],
        },
      },
    })

    // 3. Stage -> silent, zero agentapi calls
    await sidecar.service.ingestContextEvent({ source: 'qq:g1', payload: { mode: 'stage' } })
    expect(mockApi.sentMessages).toHaveLength(0)

    // 4. Inject -> queued for PreInvocation hook, STILL zero agentapi calls
    await sidecar.service.ingestContextEvent({ source: 'qq:g1', payload: { mode: 'inject' } })
    expect(mockApi.sentMessages).toHaveLength(0)

    const pre1 = await runPreInvocationHook(
      { conversationId: 'conv-main' },
      { ipcClient: directIpc },
    )
    expect(pre1.injectSteps).toHaveLength(1)
    expect(pre1.injectSteps?.[0]?.systemMessage.systemMessage).toContain('Pre-step FYI note')
    // Drained: second PreInvocation returns empty
    const pre2 = await runPreInvocationHook(
      { conversationId: 'conv-main' },
      { ipcClient: directIpc },
    )
    expect(pre2.injectSteps).toBeUndefined()

    // 5. Followup -> invokes official `agentapi send-message` with flushed staged context
    await sidecar.service.ingestContextEvent({ source: 'qq:g1', payload: { mode: 'followup' } })
    expect(mockApi.sentMessages).toHaveLength(1)
    expect(mockApi.sentMessages[0]?.conversationId).toBe('conv-main')
    expect(mockApi.sentMessages[0]?.prompt).toContain('Urgent incident!')
    expect(mockApi.sentMessages[0]?.prompt).toContain('Staged QQ digest')

    // 6. New-conversation target -> invokes `agentapi new-conversation`
    await sidecar.service.putRule({
      id: 'agy-new-conv-rule',
      name: 'New Conv Rule',
      target: { kind: 'new' },
      trigger: { ref: { kind: 'id', id: 'agy-router' } },
      drivers: [{ kind: 'event', source: 'alerts' }],
    })
    await sidecar.service.ingestContextEvent({ source: 'alerts', payload: { mode: 'followup' } })
    expect(mockApi.createdConversations).toHaveLength(1)
    expect(mockApi.createdConversations[0]?.prompt).toContain('Urgent incident!')

    // 7. Stop hook with turn_end rule -> returns inline `{ decision: 'continue' }` without extra agentapi call
    await sidecar.service.putRule({
      id: 'agy-turn-end',
      name: 'Turn End Stepper',
      target: { kind: 'session', sessionId: 'conv-loop' },
      trigger: { ref: { kind: 'id', id: 'agy-router' } },
      drivers: [{ kind: 'turn_end' }],
    })
    const stop1 = await runStopHook(
      { conversationId: 'conv-loop', continuationActive: false },
      { ipcClient: directIpc },
    )
    expect(stop1.decision).toBe('continue')
    expect(stop1.reason).toContain('Continue fixing tests')
    expect(mockApi.sentMessages).toHaveLength(1) // did NOT race via agentapi!

    // Stop hook stops cleanly when continuationActive is true
    const stop2 = await runStopHook(
      { conversationId: 'conv-loop', continuationActive: true },
      { ipcClient: directIpc },
    )
    expect(stop2.decision).toBe('allow')

    await sidecar.stop()

    // 8. Sidecar offline: Hooks fail open immediately AND MCP falls back to state.json cleanly
    expect(await runPreInvocationHook({ conversationId: 'conv-main' }, { paths })).toEqual({})
    expect(await runStopHook({ conversationId: 'conv-main' }, { paths })).toEqual({
      decision: 'allow',
    })

    const offlineMcp = new AgyMcpHandler({ paths, defaultSessionId: 'conv-main' })
    const fallbackList = await offlineMcp.handleMessage({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'wakeup_rule_list', arguments: {} },
    })
    const fallbackResult = fallbackList?.result as
      | { content?: Array<{ text?: string }> }
      | undefined
    const text = fallbackResult?.content?.[0]?.text ?? ''
    expect(text).toContain('agy-event-rule')
  })
})
