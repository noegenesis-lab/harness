import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  type AgentApiClient,
  CliAgentApiClient,
  resolveAgentApiBin,
  resolveAgentApiCommand,
} from '../src/agy-dispatcher.js'
import { startAgySidecar } from '../src/daemon.js'
import { runPreInvocationHook, runStopHook } from '../src/hooks.js'
import { type IpcRequester, IpcTimeoutError, IpcTransportError } from '../src/ipc.js'
import { AgyMcpHandler } from '../src/mcp-server.js'
import { FileWakeupQueue } from '../src/wakeup-queue.js'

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
    expect(listResult?.tools).toHaveLength(9)
    expect(listResult?.tools?.map((t) => t.name)).toEqual(
      expect.arrayContaining(['delegate_spawn', 'delegate_send', 'delegate_manage']),
    )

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

  it('prevents continuationActive stop-hook bypass, merges idle injections into followup, and avoids MCP double-execution on remote errors', async () => {
    const paths = {
      dataDir: workDir,
      stateFilePath: join(workDir, 'state.json'),
      scriptsDir: join(workDir, 'scripts'),
      socketPath: join(workDir, 'wakeup.sock'),
    }
    const mockApi = createMockAgentApi()
    const sidecar = await startAgySidecar({ paths, agentApi: mockApi.client })
    const directIpc = sidecar.ipc.createDirectClient()

    // 1. A turn_end rule that ALWAYS returns followup must NOT trigger agentapi when continuationActive === true
    await sidecar.service.saveScript({
      id: 'always-continue',
      name: 'Always Continue',
      kind: 'trigger',
      content: `process.stdout.write(JSON.stringify({ action: 'followup', prompt: 'Keep going' }));`,
    })
    await sidecar.service.putRule({
      id: 'loop-guard-rule',
      name: 'Loop Guard Rule',
      target: { kind: 'session', sessionId: 'conv-guard' },
      trigger: { ref: { kind: 'id', id: 'always-continue' } },
      drivers: [{ kind: 'turn_end' }],
    })

    const stopWhileContinuing = await runStopHook(
      { conversationId: 'conv-guard', continuationActive: true },
      { ipcClient: directIpc },
    )
    expect(stopWhileContinuing.decision).toBe('allow')
    expect(mockApi.sentMessages).toHaveLength(0)

    // 2. Idle non-waking `inject` that was never drained by PreInvocation merges into next followup
    await sidecar.service.saveScript({
      id: 'inject-then-wake',
      name: 'Inject Then Wake',
      kind: 'trigger',
      content: `
        const raw = await new Promise((r) => { let s = ''; process.stdin.on('data', c => s += c); process.stdin.on('end', () => r(s)); });
        const input = JSON.parse(raw);
        const mode = input.incomingEvents?.[0]?.payload?.mode ?? 'noop';
        if (mode === 'inject') {
          process.stdout.write(JSON.stringify({ action: 'inject', context: 'Idle FYI' }));
        } else {
          process.stdout.write(JSON.stringify({ action: 'followup', prompt: 'Main wakeup' }));
        }
      `,
    })
    await sidecar.service.putRule({
      id: 'idle-merge-rule',
      name: 'Idle Merge Rule',
      target: { kind: 'session', sessionId: 'conv-idle' },
      trigger: { ref: { kind: 'id', id: 'inject-then-wake' } },
      drivers: [{ kind: 'event', source: 'idle' }],
    })
    await sidecar.service.ingestContextEvent({ source: 'idle', payload: { mode: 'inject' } })
    expect(mockApi.sentMessages).toHaveLength(0)
    await sidecar.service.ingestContextEvent({ source: 'idle', payload: { mode: 'followup' } })
    expect(mockApi.sentMessages).toHaveLength(1)
    expect(mockApi.sentMessages[0]?.prompt).toContain('Main wakeup')
    expect(mockApi.sentMessages[0]?.prompt).toContain('Idle FYI')

    // 3. MCP must NOT fall back to state.json on Sidecar remote errors or IPC timeouts
    const mcp = new AgyMcpHandler({ paths, ipcClient: directIpc, defaultSessionId: 'conv-guard' })
    const remoteErrResp = await mcp.handleMessage({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: {
        name: 'wakeup_rule_control',
        arguments: { id: 'does-not-exist', action: 'pause' },
      },
    })
    const remoteErrResult = remoteErrResp?.result as
      | { isError?: boolean; content?: Array<{ text?: string }> }
      | undefined
    expect(remoteErrResult?.isError).toBe(true)
    expect(remoteErrResult?.content?.[0]?.text).toContain('not found')

    const timeoutClient: IpcRequester = {
      async request() {
        throw new IpcTimeoutError('timed out waiting for sidecar')
      },
    }
    const timeoutMcp = new AgyMcpHandler({
      paths,
      ipcClient: timeoutClient,
      defaultSessionId: 'conv-guard',
    })
    const timeoutResp = await timeoutMcp.handleMessage({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: { name: 'wakeup_rule_list', arguments: {} },
    })
    const timeoutResult = timeoutResp?.result as
      | { isError?: boolean; content?: Array<{ text?: string }> }
      | undefined
    expect(timeoutResult?.isError).toBe(true)
    expect(timeoutResult?.content?.[0]?.text).toContain('timed out')

    await sidecar.stop()
  })

  it('starts an embedded daemon automatically when embeddedDaemon is enabled and no external Sidecar is reachable, and skips when external Sidecar is live', async () => {
    const paths = {
      dataDir: workDir,
      stateFilePath: join(workDir, 'embedded-state.json'),
      scriptsDir: join(workDir, 'embedded-scripts'),
      socketPath: join(workDir, 'embedded-wakeup.sock'),
    }

    // 1. No external Sidecar -> embedded daemon starts and runs rules + agentapi wakeups!
    const offlineProbe: IpcRequester = {
      async request() {
        throw new IpcTransportError('connect ENOENT', 'ENOENT')
      },
    }
    const mockApi = createMockAgentApi()
    const embeddedMcp = new AgyMcpHandler({
      paths,
      ipcClient: offlineProbe,
      embeddedDaemon: true,
      defaultSessionId: 'conv-cli',
      agentApi: mockApi.client,
    })

    const embeddedHandle = await embeddedMcp.ensureDaemon()
    expect(embeddedHandle).toBeDefined()
    if (embeddedHandle === undefined) {
      throw new Error('Expected embedded daemon handle')
    }

    await embeddedMcp.handleMessage({
      jsonrpc: '2.0',
      id: 20,
      method: 'tools/call',
      params: {
        name: 'wakeup_script_manage',
        arguments: {
          action: 'save',
          id: 'cli-ping',
          name: 'CLI Ping',
          kind: 'trigger',
          content: `process.stdout.write(JSON.stringify({ action: 'followup', prompt: 'Hello from embedded agy CLI daemon!' }));`,
        },
      },
    })
    await embeddedMcp.handleMessage({
      jsonrpc: '2.0',
      id: 21,
      method: 'tools/call',
      params: {
        name: 'wakeup_rule_put',
        arguments: {
          id: 'cli-ping-rule',
          name: 'CLI Ping Rule',
          trigger: { ref: { kind: 'id', id: 'cli-ping' } },
          drivers: [{ kind: 'turn_end' }],
        },
      },
    })
    await embeddedMcp.handleMessage({
      jsonrpc: '2.0',
      id: 22,
      method: 'tools/call',
      params: {
        name: 'wakeup_rule_control',
        arguments: { id: 'cli-ping-rule', action: 'run_now' },
      },
    })

    expect(mockApi.sentMessages).toHaveLength(1)
    expect(mockApi.sentMessages[0]?.conversationId).toBe('conv-cli')
    expect(mockApi.sentMessages[0]?.prompt).toContain('Hello from embedded agy CLI daemon!')

    // 2. When an external Sidecar IS reachable, embeddedDaemon stays a pure proxy (no duplicate daemon)
    const proxyMcp = new AgyMcpHandler({
      paths,
      ipcClient: embeddedHandle.ipc.createDirectClient(),
      embeddedDaemon: true,
      defaultSessionId: 'conv-cli',
    })
    expect(await proxyMcp.ensureDaemon()).toBeUndefined()
    const listResp = await proxyMcp.handleMessage({
      jsonrpc: '2.0',
      id: 23,
      method: 'tools/call',
      params: { name: 'wakeup_rule_list', arguments: {} },
    })
    const listText =
      (listResp?.result as { content?: Array<{ text?: string }> } | undefined)?.content?.[0]
        ?.text ?? ''
    expect(listText).toContain('cli-ping-rule')

    await proxyMcp.close()
    await embeddedMcp.close()
  })

  it('resolves agentapi executable precedence, reports missing ANTIGRAVITY_LS_ADDRESS clearly, tracks last seen conversation from hooks, and respects USER_CANCELED stop hooks', async () => {
    // 1. resolveAgentApiBin precedence
    const home = '/fake/home'
    const cliBin = join(home, '.gemini', 'antigravity-cli', 'bin', 'agentapi')
    const appDataBin = join('/fake/appdata', 'bin', 'agentapi')
    expect(
      resolveAgentApiBin(
        '/explicit/agentapi',
        { AGENTAPI_BIN: '/env/agentapi', HOME: home },
        () => true,
      ),
    ).toBe('/explicit/agentapi')
    expect(
      resolveAgentApiBin(
        undefined,
        { AGENTAPI_BIN: '/env/agentapi', ANTIGRAVITY_AGENTAPI_EXE: '/agy/agentapi', HOME: home },
        () => true,
      ),
    ).toBe('/env/agentapi')
    expect(
      resolveAgentApiBin(
        undefined,
        { ANTIGRAVITY_AGENTAPI_EXE: '/agy/agentapi', HOME: home },
        () => true,
      ),
    ).toBe('/agy/agentapi')
    expect(
      resolveAgentApiBin(
        undefined,
        { ANTIGRAVITY_APP_DATA_DIR: '/fake/appdata', HOME: home },
        (p) => p === appDataBin || p === cliBin,
      ),
    ).toBe(appDataBin)
    expect(resolveAgentApiBin(undefined, { HOME: home }, (p) => p === cliBin)).toBe(cliBin)
    expect(resolveAgentApiBin(undefined, { HOME: home }, () => false)).toBe('agentapi')
    expect(
      resolveAgentApiCommand(
        undefined,
        { ANTIGRAVITY_AGENTAPI_EXE: '/Users/dev/.local/bin/agy', HOME: home },
        () => true,
      ),
    ).toEqual({
      command: '/Users/dev/.local/bin/agy',
      baseArgs: ['agentapi'],
    })
    expect(
      resolveAgentApiCommand(
        undefined,
        { ANTIGRAVITY_AGENTAPI_EXE: '/agy/agentapi', HOME: home },
        () => true,
      ),
    ).toEqual({
      command: '/agy/agentapi',
      baseArgs: [],
    })

    // 2. CliAgentApiClient appends clear guidance when ANTIGRAVITY_LS_ADDRESS is missing
    const fakeAgentApi = join(workDir, 'fake-agentapi.mjs')
    await writeFile(
      fakeAgentApi,
      `#!/usr/bin/env node\nprocess.stderr.write('{"error":"ANTIGRAVITY_LS_ADDRESS is not set"}\\n');\nprocess.exit(1);\n`,
      'utf8',
    )
    await chmod(fakeAgentApi, 0o755)
    const cliClient = new CliAgentApiClient(fakeAgentApi, 5_000)
    await expect(cliClient.sendMessage('conv-1', 'ping')).rejects.toThrow(
      /Antigravity App Sidecar environment with ANTIGRAVITY_LS_ADDRESS/,
    )

    // 3. WakeupIpcServer tracks lastSeenConversationId from hooks and supplies default sessionId
    const paths = {
      dataDir: workDir,
      stateFilePath: join(workDir, 'session-state.json'),
      scriptsDir: join(workDir, 'session-scripts'),
      socketPath: join(workDir, 'session-wakeup.sock'),
    }
    const mockApi = createMockAgentApi()
    const sidecar = await startAgySidecar({ paths, agentApi: mockApi.client })
    const directIpc = sidecar.ipc.createDirectClient()

    await runPreInvocationHook({ conversationId: 'conv-auto-tracked' }, { ipcClient: directIpc })

    const health = await directIpc.request<{
      ok: boolean
      agentApiAvailable: boolean
      lastSeenConversationId?: string
    }>({ method: 'health' })
    expect(health.ok).toBe(true)
    expect(typeof health.agentApiAvailable).toBe('boolean')
    expect(health.lastSeenConversationId).toBe('conv-auto-tracked')

    // MCP handler without explicit defaultSessionId (and without ANTIGRAVITY_CONVERSATION_ID env)
    // still resolves target via lastSeenConversationId tracked by hooks
    const prevConvEnv = process.env.ANTIGRAVITY_CONVERSATION_ID
    delete process.env.ANTIGRAVITY_CONVERSATION_ID
    const mcp = new AgyMcpHandler({ paths, ipcClient: directIpc })
    if (prevConvEnv !== undefined) {
      process.env.ANTIGRAVITY_CONVERSATION_ID = prevConvEnv
    }
    await mcp.handleMessage({
      jsonrpc: '2.0',
      id: 30,
      method: 'tools/call',
      params: {
        name: 'wakeup_script_manage',
        arguments: {
          action: 'save',
          id: 'auto-session-trigger',
          name: 'Auto Session Trigger',
          kind: 'trigger',
          content: `process.stdout.write(JSON.stringify({ action: 'followup', prompt: 'Hello auto session' }));`,
        },
      },
    })
    const putResp = await mcp.handleMessage({
      jsonrpc: '2.0',
      id: 31,
      method: 'tools/call',
      params: {
        name: 'wakeup_rule_put',
        arguments: {
          id: 'auto-session-rule',
          name: 'Auto Session Rule',
          trigger: { ref: { kind: 'id', id: 'auto-session-trigger' } },
          drivers: [{ kind: 'turn_end' }],
        },
      },
    })
    const putResult = putResp?.result as
      | { isError?: boolean; content?: Array<{ text?: string }> }
      | undefined
    expect(putResult?.isError).toBeUndefined()
    expect(putResult?.content?.[0]?.text).toContain('conv-auto-tracked')

    // 4. Stop hook with terminationReason: 'USER_CANCELED' allows stop without firing turn_end
    const stopCanceled = await runStopHook(
      {
        conversationId: 'conv-auto-tracked',
        continuationActive: false,
        terminationReason: 'USER_CANCELED',
      },
      { ipcClient: directIpc },
    )
    expect(stopCanceled.decision).toBe('allow')
    expect(mockApi.sentMessages).toHaveLength(0)

    await sidecar.stop()
  })

  it('queues wakeups into FileWakeupQueue when ANTIGRAVITY_LS_ADDRESS is absent, waking active waiters without hook contention and falling back to Stop/PreInvocation hooks when no waiter is armed', async () => {
    const prevLsAddress = process.env.ANTIGRAVITY_LS_ADDRESS
    delete process.env.ANTIGRAVITY_LS_ADDRESS

    const paths = {
      dataDir: workDir,
      stateFilePath: join(workDir, 'cli-queue-state.json'),
      scriptsDir: join(workDir, 'cli-queue-scripts'),
      socketPath: join(workDir, 'cli-queue-wakeup.sock'),
      wakeupQueueDir: join(workDir, 'wakeups'),
    }

    const sidecar = await startAgySidecar({ paths })
    const directIpc = sidecar.ipc.createDirectClient()
    const queue = new FileWakeupQueue(paths.wakeupQueueDir)

    try {
      await sidecar.service.saveScript({
        id: 'cli-queue-trigger',
        name: 'CLI Queue Trigger',
        kind: 'trigger',
        content: `
          const raw = await new Promise((r) => { let s = ''; process.stdin.on('data', c => s += c); process.stdin.on('end', () => r(s)); });
          const input = JSON.parse(raw);
          const msg = input.incomingEvents?.[0]?.payload?.msg ?? 'ping';
          process.stdout.write(JSON.stringify({ action: 'followup', prompt: 'Wake: ' + msg }));
        `,
      })
      await sidecar.service.putRule({
        id: 'cli-queue-rule',
        name: 'CLI Queue Rule',
        target: { kind: 'session', sessionId: 'conv-wait' },
        trigger: { ref: { kind: 'id', id: 'cli-queue-trigger' } },
        drivers: [{ kind: 'event', source: 'delegate:*' }],
      })

      // 1. Armed waiter receives the wakeup immediately via fs.watch, while PreInvocation does not steal it
      const waitPromise = queue.waitForWakeups('conv-wait', {
        timeoutMs: 5_000,
        pollIntervalMs: 50,
      })

      // Wait briefly until waiter marker is active
      for (let i = 0; i < 40; i += 1) {
        if (await queue.hasActiveWaiter('conv-wait')) break
        await new Promise((r) => setTimeout(r, 25))
      }
      expect(await queue.hasActiveWaiter('conv-wait')).toBe(true)

      const preWhileWaiting = await runPreInvocationHook(
        { conversationId: 'conv-wait' },
        { ipcClient: directIpc },
      )
      expect(preWhileWaiting.injectSteps).toBeUndefined()

      await sidecar.service.ingestContextEvent({
        source: 'delegate:sub-1',
        payload: { msg: 'subagent done' },
      })

      const waited = await waitPromise
      expect(waited).toHaveLength(1)
      expect(waited[0]?.text).toContain('Wake: subagent done')
      expect(await queue.hasActiveWaiter('conv-wait')).toBe(false)

      // Release turn-end lock so rule can fire again
      await runStopHook(
        { conversationId: 'conv-wait', continuationActive: true },
        { ipcClient: directIpc },
      )

      // 2. Without an active waiter, Stop hook claims the queued wakeup inline as continuation
      await sidecar.service.ingestContextEvent({
        source: 'delegate:sub-2',
        payload: { msg: 'mid-turn result' },
      })
      const stopResult = await runStopHook(
        { conversationId: 'conv-wait', continuationActive: false },
        { ipcClient: directIpc },
      )
      expect(stopResult.decision).toBe('continue')
      expect(stopResult.reason).toContain('Wake: mid-turn result')

      // Drained: PreInvocation sees nothing left (zero duplicates)
      const preAfterStop = await runPreInvocationHook(
        { conversationId: 'conv-wait' },
        { ipcClient: directIpc },
      )
      expect(preAfterStop.injectSteps).toBeUndefined()

      // Release turn-end lock again and test PreInvocation fallback when no waiter is armed
      await runStopHook(
        { conversationId: 'conv-wait', continuationActive: true },
        { ipcClient: directIpc },
      )
      await sidecar.service.ingestContextEvent({
        source: 'delegate:sub-3',
        payload: { msg: 'idle missed result' },
      })
      const preFallback = await runPreInvocationHook(
        { conversationId: 'conv-wait' },
        { ipcClient: directIpc },
      )
      expect(preFallback.injectSteps).toHaveLength(1)
      expect(preFallback.injectSteps?.[0]?.systemMessage.systemMessage).toContain(
        'Wake: idle missed result',
      )
    } finally {
      await sidecar.stop()
      if (prevLsAddress !== undefined) {
        process.env.ANTIGRAVITY_LS_ADDRESS = prevLsAddress
      }
    }
  })
})
