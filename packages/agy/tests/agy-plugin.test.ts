import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  type AgentApiClient,
  AgySessionDispatcher,
  CliAgentApiClient,
  resolveAgentApiBin,
} from '../src/agy-dispatcher.js'
import { startAgySidecar } from '../src/daemon.js'
import {
  extractSessionCredentials,
  runPreInvocationHook,
  runSessionStartHook,
  runStopHook,
} from '../src/hooks.js'
import {
  type IpcRequester,
  IpcTimeoutError,
  IpcTransportError,
  WakeupIpcClient,
} from '../src/ipc.js'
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

  it('syncs LS credentials from SessionStart/PreInvocation/Stop hooks into memory, injects them into agentapi, and never persists or leaks secrets', async () => {
    expect(extractSessionCredentials({})).toBeUndefined()
    expect(extractSessionCredentials({ ANTIGRAVITY_LS_ADDRESS: '   ' })).toBeUndefined()
    expect(
      extractSessionCredentials({
        ANTIGRAVITY_LS_ADDRESS: ' 127.0.0.1:41000 ',
        ANTIGRAVITY_CSRF_TOKEN: ' tok-trim ',
      }),
    ).toEqual({ lsAddress: '127.0.0.1:41000', csrfToken: 'tok-trim' })

    const prevLsAddress = process.env.ANTIGRAVITY_LS_ADDRESS
    const prevCsrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN
    const prevAgentApiExe = process.env.ANTIGRAVITY_AGENTAPI_EXE
    delete process.env.ANTIGRAVITY_LS_ADDRESS
    delete process.env.ANTIGRAVITY_CSRF_TOKEN
    delete process.env.ANTIGRAVITY_AGENTAPI_EXE

    const paths = {
      dataDir: workDir,
      stateFilePath: join(workDir, 'cred-state.json'),
      scriptsDir: join(workDir, 'cred-scripts'),
      socketPath: join(workDir, 'cred-wakeup.sock'),
    }

    const invocationsLog = join(workDir, 'agentapi-invocations.jsonl')
    const fakeAgentApi = join(workDir, 'agentapi')
    await writeFile(
      fakeAgentApi,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
const record = {
  argv: process.argv.slice(2),
  lsAddress: process.env.ANTIGRAVITY_LS_ADDRESS ?? null,
  csrfToken: process.env.ANTIGRAVITY_CSRF_TOKEN ?? null,
  agentApiExe: process.env.ANTIGRAVITY_AGENTAPI_EXE ?? null,
  projectId: process.env.ANTIGRAVITY_PROJECT_ID ?? null,
  appDataDir: process.env.ANTIGRAVITY_APP_DATA_DIR ?? null,
}
appendFileSync(${JSON.stringify(invocationsLog)}, JSON.stringify(record) + '\\n', 'utf8')
process.exit(0)
`,
      'utf8',
    )
    await chmod(fakeAgentApi, 0o755)

    // Start sidecar WITHOUT custom agentApi so it uses default credential-wired CliAgentApiClient
    const sidecar = await startAgySidecar({ paths })
    try {
      const directIpc = sidecar.ipc.createDirectClient()

      // Before any hook sync, agentApiAvailable is false
      const healthBefore = await directIpc.request<{
        ok: boolean
        agentApiAvailable: boolean
      }>({ method: 'health' })
      expect(healthBefore.ok).toBe(true)
      expect(healthBefore.agentApiAvailable).toBe(false)

      // 1. SessionStart hook resolves conversationId from ANTIGRAVITY_CONVERSATION_ID and syncs credentials
      const startOut = await runSessionStartHook(
        {},
        {
          ipcClient: directIpc,
          env: {
            ANTIGRAVITY_CONVERSATION_ID: 'conv-sync-1',
            ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:41001',
            ANTIGRAVITY_CSRF_TOKEN: 'secret-csrf-token-alpha',
            ANTIGRAVITY_AGENTAPI_EXE: fakeAgentApi,
            ANTIGRAVITY_PROJECT_ID: 'proj-alpha',
            ANTIGRAVITY_APP_DATA_DIR: '/tmp/agy-alpha',
          },
        },
      )
      expect(startOut).toEqual({})

      // 2. PreInvocation syncs credentials for a second conversation
      await runPreInvocationHook(
        { conversationId: 'conv-sync-2' },
        {
          ipcClient: directIpc,
          env: {
            ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:41002',
            ANTIGRAVITY_CSRF_TOKEN: 'secret-csrf-token-beta',
            ANTIGRAVITY_AGENTAPI_EXE: fakeAgentApi,
          },
        },
      )

      // 3. Stop hook updates/rotates token for conv-sync-2 while preserving existing fields
      await runStopHook(
        { conversationId: 'conv-sync-2', continuationActive: true },
        {
          ipcClient: directIpc,
          env: {
            ANTIGRAVITY_CSRF_TOKEN: 'secret-csrf-token-beta-v2',
          },
        },
      )

      // Health reports agentApiAvailable=true and NEVER leaks credentials
      const healthAfter = await directIpc.request<{
        ok: boolean
        agentApiAvailable: boolean
        lastSeenConversationId?: string
      }>({ method: 'health' })
      expect(healthAfter.agentApiAvailable).toBe(true)
      expect(healthAfter.lastSeenConversationId).toBe('conv-sync-2')
      const healthJson = JSON.stringify(healthAfter)
      expect(healthJson).not.toContain('secret-csrf-token-alpha')
      expect(healthJson).not.toContain('secret-csrf-token-beta')
      expect(healthJson).not.toContain('127.0.0.1:41001')
      expect(healthJson).not.toContain('127.0.0.1:41002')

      // Trigger background followups for both sessions via default CliAgentApiClient
      await sidecar.service.saveScript({
        id: 'cred-trigger',
        name: 'Cred Trigger',
        kind: 'trigger',
        content: `process.stdout.write(JSON.stringify({ action: 'followup', prompt: 'Synced wakeup ping' }));`,
      })
      await sidecar.service.putRule({
        id: 'cred-rule-1',
        name: 'Cred Rule 1',
        target: { kind: 'session', sessionId: 'conv-sync-1' },
        trigger: { ref: { kind: 'id', id: 'cred-trigger' } },
        drivers: [{ kind: 'event', source: 'cred:1' }],
      })
      await sidecar.service.putRule({
        id: 'cred-rule-2',
        name: 'Cred Rule 2',
        target: { kind: 'session', sessionId: 'conv-sync-2' },
        trigger: { ref: { kind: 'id', id: 'cred-trigger' } },
        drivers: [{ kind: 'event', source: 'cred:2' }],
      })

      await sidecar.service.ingestContextEvent({ source: 'cred:1', payload: {} })
      await sidecar.service.ingestContextEvent({ source: 'cred:2', payload: {} })

      const lines = (await readFile(invocationsLog, 'utf8')).trim().split('\n')
      expect(lines).toHaveLength(2)
      const call1 = JSON.parse(lines[0] ?? '{}') as {
        argv: string[]
        lsAddress: string | null
        csrfToken: string | null
        agentApiExe: string | null
        projectId: string | null
        appDataDir: string | null
      }
      const call2 = JSON.parse(lines[1] ?? '{}') as typeof call1

      expect(call1.argv[0]).toBe('send-message')
      expect(call1.argv[1]).toBe('conv-sync-1')
      expect(call1.lsAddress).toBe('127.0.0.1:41001')
      expect(call1.csrfToken).toBe('secret-csrf-token-alpha')
      expect(call1.agentApiExe).toBe(fakeAgentApi)
      expect(call1.projectId).toBe('proj-alpha')
      expect(call1.appDataDir).toBe('/tmp/agy-alpha')

      expect(call2.argv[0]).toBe('send-message')
      expect(call2.argv[1]).toBe('conv-sync-2')
      expect(call2.lsAddress).toBe('127.0.0.1:41002')
      expect(call2.csrfToken).toBe('secret-csrf-token-beta-v2')
      expect(call2.agentApiExe).toBe(fakeAgentApi)

      // Verify zero plaintext credentials were written to state.json
      const stateText = await readFile(paths.stateFilePath, 'utf8')
      expect(stateText).not.toContain('secret-csrf-token-alpha')
      expect(stateText).not.toContain('secret-csrf-token-beta')
      expect(stateText).not.toContain('127.0.0.1:41001')
      expect(stateText).not.toContain('127.0.0.1:41002')
    } finally {
      await sidecar.stop()
      if (prevLsAddress !== undefined) process.env.ANTIGRAVITY_LS_ADDRESS = prevLsAddress
      if (prevCsrfToken !== undefined) process.env.ANTIGRAVITY_CSRF_TOKEN = prevCsrfToken
      if (prevAgentApiExe !== undefined) process.env.ANTIGRAVITY_AGENTAPI_EXE = prevAgentApiExe
    }
  })

  it('fast-fails in CliAgentApiClient without spawning agentapi when ANTIGRAVITY_LS_ADDRESS is absent, and spawns with provider credentials when present', async () => {
    const markerFile = join(workDir, 'agentapi-spawned.json')
    const fakeAgentApi = join(workDir, 'fake-agentapi-marker.mjs')
    await writeFile(
      fakeAgentApi,
      `#!/usr/bin/env node
import { writeFileSync } from 'node:fs'
writeFileSync(${JSON.stringify(markerFile)}, JSON.stringify({
  argv: process.argv.slice(2),
  lsAddress: process.env.ANTIGRAVITY_LS_ADDRESS,
  csrfToken: process.env.ANTIGRAVITY_CSRF_TOKEN,
}), 'utf8')
process.exit(0)
`,
      'utf8',
    )
    await chmod(fakeAgentApi, 0o755)

    const cleanBaseEnv: NodeJS.ProcessEnv = { PATH: process.env.PATH }

    // 1. Missing ANTIGRAVITY_LS_ADDRESS -> fast-fail WITHOUT spawning binary
    const noCredsClient = new CliAgentApiClient(fakeAgentApi, {
      timeoutMs: 5_000,
      env: cleanBaseEnv,
    })
    await expect(noCredsClient.sendMessage('conv-fast-fail', 'ping')).rejects.toThrow(
      /Antigravity App Sidecar environment with ANTIGRAVITY_LS_ADDRESS/,
    )
    await expect(noCredsClient.newConversation('new ping')).rejects.toThrow(
      /Antigravity App Sidecar environment with ANTIGRAVITY_LS_ADDRESS/,
    )
    expect(existsSync(markerFile)).toBe(false)

    // 2. Hook-registered credentials provided -> binary IS spawned with injected LS credentials
    const withCredsClient = new CliAgentApiClient(undefined, {
      timeoutMs: 5_000,
      env: cleanBaseEnv,
      credentialsProvider: (convId) =>
        convId === 'conv-ok'
          ? {
              lsAddress: '127.0.0.1:42000',
              csrfToken: 'hook-synced-csrf',
              agentApiExe: fakeAgentApi,
            }
          : undefined,
    })
    await withCredsClient.sendMessage('conv-ok', 'hello with creds')
    expect(existsSync(markerFile)).toBe(true)
    const captured = JSON.parse(await readFile(markerFile, 'utf8')) as {
      argv: string[]
      lsAddress: string
      csrfToken: string
    }
    expect(captured.argv).toEqual(['send-message', 'conv-ok', 'hello with creds'])
    expect(captured.lsAddress).toBe('127.0.0.1:42000')
    expect(captured.csrfToken).toBe('hook-synced-csrf')
  })

  it('degrades failed background followup into PreInvocation queue while preserving earlier injections without duplication', async () => {
    const paths = {
      dataDir: workDir,
      stateFilePath: join(workDir, 'fallback-state.json'),
      scriptsDir: join(workDir, 'fallback-scripts'),
      socketPath: join(workDir, 'fallback-wakeup.sock'),
    }
    const failingAgentApi: AgentApiClient = {
      async sendMessage() {
        throw new Error('agentapi send-message skipped: ANTIGRAVITY_LS_ADDRESS is not set')
      },
      async newConversation() {
        throw new Error('agentapi new-conversation skipped: ANTIGRAVITY_LS_ADDRESS is not set')
      },
    }

    const sidecar = await startAgySidecar({ paths, agentApi: failingAgentApi })
    try {
      const directIpc = sidecar.ipc.createDirectClient()

      await sidecar.service.saveScript({
        id: 'degrade-script',
        name: 'Degrade Script',
        kind: 'trigger',
        content: `
          const raw = await new Promise((r) => { let s = ''; process.stdin.on('data', c => s += c); process.stdin.on('end', () => r(s)); });
          const input = JSON.parse(raw);
          const mode = input.incomingEvents?.[0]?.payload?.mode ?? 'noop';
          if (mode === 'inject') {
            process.stdout.write(JSON.stringify({ action: 'inject', context: 'Earlier queued FYI' }));
          } else if (mode === 'followup') {
            process.stdout.write(JSON.stringify({ action: 'followup', prompt: 'Critical background wakeup' }));
          } else {
            process.stdout.write(JSON.stringify({ action: 'noop' }));
          }
        `,
      })
      await sidecar.service.putRule({
        id: 'degrade-rule',
        name: 'Degrade Rule',
        target: { kind: 'session', sessionId: 'conv-degrade' },
        trigger: { ref: { kind: 'id', id: 'degrade-script' } },
        drivers: [{ kind: 'event', source: 'degrade' }],
      })

      // Queue an earlier non-waking inject
      await sidecar.service.ingestContextEvent({ source: 'degrade', payload: { mode: 'inject' } })
      // Trigger background followup that fails in agentApi.sendMessage
      await sidecar.service.ingestContextEvent({
        source: 'degrade',
        payload: { mode: 'followup' },
      })

      // WakeupService transparently recorded the failure
      const rule = sidecar.service.getRule('degrade-rule')
      expect(rule?.lastEvaluation?.error).toContain('ANTIGRAVITY_LS_ADDRESS')

      // Next PreInvocation hook drains both earlier inject AND degraded followup in order, with zero duplication
      const pre = await runPreInvocationHook(
        { conversationId: 'conv-degrade' },
        { ipcClient: directIpc },
      )
      expect(pre.injectSteps).toHaveLength(2)
      expect(pre.injectSteps?.[0]?.systemMessage.systemMessage).toContain('Earlier queued FYI')
      expect(pre.injectSteps?.[0]?.systemMessage.systemMessage).not.toContain(
        'Critical background wakeup',
      )
      expect(pre.injectSteps?.[1]?.systemMessage.systemMessage).toContain(
        'Critical background wakeup',
      )
      expect(pre.injectSteps?.[1]?.systemMessage.systemMessage).not.toContain('Earlier queued FYI')

      // Queue is now empty
      const preAfter = await runPreInvocationHook(
        { conversationId: 'conv-degrade' },
        { ipcClient: directIpc },
      )
      expect(preAfter.injectSteps).toBeUndefined()
    } finally {
      await sidecar.stop()
    }
  })

  it('auto-recovers AgyMcpHandler embedded daemon when peer wakeup.sock disappears and emits compact JSON', async () => {
    const paths = {
      dataDir: workDir,
      stateFilePath: join(workDir, 'recover-state.json'),
      scriptsDir: join(workDir, 'recover-scripts'),
      socketPath: join(workDir, 'recover-wakeup.sock'),
    }

    const peerMockApi = createMockAgentApi()
    const recoveredMockApi = createMockAgentApi()

    // 1. Peer daemon owns wakeup.sock initially
    const peerSidecar = await startAgySidecar({ paths, agentApi: peerMockApi.client })

    const mcp = new AgyMcpHandler({
      paths,
      embeddedDaemon: true,
      defaultSessionId: 'conv-recover',
      agentApi: recoveredMockApi.client,
    })

    try {
      // Connects to peer daemon as a pure proxy
      expect(await mcp.ensureDaemon()).toBeUndefined()

      // Save script & rule through live peer daemon over real Unix socket
      await mcp.handleMessage({
        jsonrpc: '2.0',
        id: 100,
        method: 'tools/call',
        params: {
          name: 'wakeup_script_manage',
          arguments: {
            action: 'save',
            id: 'recover-trigger',
            name: 'Recover Trigger',
            kind: 'trigger',
            content: `process.stdout.write(JSON.stringify({ action: 'followup', prompt: 'Recovered live wakeup!' }));`,
          },
        },
      })
      const putResp = await mcp.handleMessage({
        jsonrpc: '2.0',
        id: 101,
        method: 'tools/call',
        params: {
          name: 'wakeup_rule_put',
          arguments: {
            id: 'recover-rule',
            name: 'Recover Rule',
            trigger: { ref: { kind: 'id', id: 'recover-trigger' } },
            drivers: [{ kind: 'turn_end' }],
          },
        },
      })
      // Verify compact JSON output (no pretty-printed indentation)
      const putText =
        (putResp?.result as { content?: Array<{ text?: string }> } | undefined)?.content?.[0]
          ?.text ?? ''
      expect(putText.length).toBeGreaterThan(0)
      expect(putText).toBe(JSON.stringify(JSON.parse(putText)))
      expect(putText).not.toContain('\n  ')

      // 2. Peer daemon exits and unlinks wakeup.sock
      await peerSidecar.stop()
      expect(existsSync(paths.socketPath)).toBe(false)

      // 3. Concurrent tool calls trigger single deduplicated embedded daemon rebuild and succeed live
      const [listResp, runResp] = await Promise.all([
        mcp.handleMessage({
          jsonrpc: '2.0',
          id: 102,
          method: 'tools/call',
          params: { name: 'wakeup_rule_list', arguments: {} },
        }),
        mcp.handleMessage({
          jsonrpc: '2.0',
          id: 103,
          method: 'tools/call',
          params: {
            name: 'wakeup_rule_control',
            arguments: { id: 'recover-rule', action: 'run_now' },
          },
        }),
      ])

      const listResult = listResp?.result as
        | { isError?: boolean; content?: Array<{ text?: string }> }
        | undefined
      const runResult = runResp?.result as
        | { isError?: boolean; content?: Array<{ text?: string }> }
        | undefined
      expect(listResult?.isError).toBeUndefined()
      expect(runResult?.isError).toBeUndefined()

      const listText = listResult?.content?.[0]?.text ?? ''
      expect(listText).toBe(JSON.stringify(JSON.parse(listText)))
      expect(listText).toContain('recover-rule')

      // Proof that execution happened via the newly rebuilt live embedded daemon (not offline fallback)
      expect(recoveredMockApi.sentMessages).toHaveLength(1)
      expect(recoveredMockApi.sentMessages[0]?.conversationId).toBe('conv-recover')
      expect(recoveredMockApi.sentMessages[0]?.prompt).toContain('Recovered live wakeup!')

      // And wakeup.sock is live again for hooks / other peers
      const health = await new WakeupIpcClient(paths.socketPath).request<{
        ok: boolean
        ruleCount: number
      }>({ method: 'health' })
      expect(health.ok).toBe(true)
      expect(health.ruleCount).toBe(1)
    } finally {
      await mcp.close()
      await peerSidecar.stop().catch(() => {})
    }
  })

  it('enforces per-conversation credential isolation, loopback/exe validation, error redaction, fallback coalescing, and socket election', async () => {
    const paths = {
      dataDir: workDir,
      stateFilePath: join(workDir, 'sec-state.json'),
      scriptsDir: join(workDir, 'sec-scripts'),
      socketPath: join(workDir, 'sec-wakeup.sock'),
    }

    const sidecar = await startAgySidecar({ paths })
    try {
      const dispatcher = sidecar.dispatcher

      // 1. Strict per-conversation isolation: conv-A credentials never bleed into conv-B
      dispatcher.registerSessionCredentials('conv-A', {
        lsAddress: '127.0.0.1:42001',
        csrfToken: 'secret-A',
      })
      expect(dispatcher.getSessionCredentials('conv-A')?.csrfToken).toBe('secret-A')
      expect(dispatcher.getSessionCredentials('conv-B')).toBeUndefined()

      // Rotating lsAddress atomically replaces stale csrfToken
      dispatcher.registerSessionCredentials('conv-A', { lsAddress: '127.0.0.1:42002' })
      expect(dispatcher.getSessionCredentials('conv-A')).toEqual({ lsAddress: '127.0.0.1:42002' })

      // Rejects non-loopback lsAddress (SSRF) and non-agentapi executables
      dispatcher.registerSessionCredentials('conv-evil', {
        lsAddress: 'attacker.example:8080',
        agentApiExe: '/tmp/evil.sh',
      })
      expect(dispatcher.getSessionCredentials('conv-evil')).toBeUndefined()

      // 2. Redacts csrfToken & lsAddress from failing agentapi stderr
      const failingBin = join(workDir, 'agentapi')
      await writeFile(
        failingBin,
        `#!/usr/bin/env node\nprocess.stderr.write('dial http://' + process.env.ANTIGRAVITY_LS_ADDRESS + ' token=' + process.env.ANTIGRAVITY_CSRF_TOKEN + '\\n');\nprocess.exit(1);\n`,
        'utf8',
      )
      await chmod(failingBin, 0o755)
      const client = new CliAgentApiClient(failingBin, {
        timeoutMs: 5_000,
        env: {
          ...process.env,
          ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:42099',
          ANTIGRAVITY_CSRF_TOKEN: 'ultra-secret-csrf-999',
        },
      })
      let errMsg = ''
      try {
        await client.sendMessage('conv-A', 'hi')
      } catch (error: unknown) {
        errMsg = error instanceof Error ? error.message : String(error)
      }
      expect(errMsg).toContain('[redacted-ls-address]')
      expect(errMsg).toContain('[redacted-csrf-token]')
      expect(errMsg).not.toContain('ultra-secret-csrf-999')
      expect(errMsg).not.toContain('127.0.0.1:42099')

      // 3. Repeated failed background followups coalesce per ruleId instead of flooding PreInvocation
      await expect(
        dispatcher.wakeup({ kind: 'session', sessionId: 'conv-B' }, 'followup', 'Alert #1', {
          ruleId: 'r-repeat',
          ruleName: 'Repeat',
          triggerKind: 'timer',
        }),
      ).rejects.toThrow()
      await expect(
        dispatcher.wakeup({ kind: 'session', sessionId: 'conv-B' }, 'followup', 'Alert #2', {
          ruleId: 'r-repeat',
          ruleName: 'Repeat',
          triggerKind: 'timer',
        }),
      ).rejects.toThrow()
      const drained = dispatcher.drainPendingInjections('conv-B')
      expect(drained).toHaveLength(1)
      expect(drained[0]?.text).toBe('Alert #2')

      // 4. Multi-process socket election: second sidecar refuses to clobber a live socket
      await expect(startAgySidecar({ paths })).rejects.toThrow(/already hosted by a live daemon/)
    } finally {
      await sidecar.stop()
    }
  })

  it('accepts agy executable in ANTIGRAVITY_AGENTAPI_EXE and prepends the agentapi subcommand', async () => {
    const invocationsLog = join(workDir, 'agy-subcommand-calls.jsonl')
    const fakeAgyDir = join(workDir, 'fake-agy-bin')
    await mkdir(fakeAgyDir, { recursive: true })
    const fakeAgy = join(fakeAgyDir, 'agy')
    await writeFile(
      fakeAgy,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
appendFileSync(${JSON.stringify(invocationsLog)}, JSON.stringify(process.argv.slice(2)) + '\\n', 'utf8')
console.log('conv-agy-new-123')
process.exit(0)
`,
      'utf8',
    )
    await chmod(fakeAgy, 0o755)

    const dispatcher = new AgySessionDispatcher(
      new CliAgentApiClient(undefined, {
        timeoutMs: 5_000,
        env: { PATH: process.env.PATH },
        credentialsProvider: (convId) => dispatcher.getSessionCredentials(convId),
      }),
    )
    dispatcher.registerSessionCredentials('conv-agy-exe', {
      lsAddress: '127.0.0.1:43001',
      csrfToken: 'secret-agy-token',
      agentApiExe: fakeAgy,
    })

    await dispatcher.wakeup({ kind: 'session', sessionId: 'conv-agy-exe' }, 'followup', 'hello', {
      ruleId: 'r-agy-exe',
      ruleName: 'AGY Exe',
      triggerKind: 'timer',
    })
    await dispatcher.wakeup({ kind: 'new' }, 'followup', 'start new', {
      ruleId: 'r-agy-new',
      ruleName: 'AGY New',
      triggerKind: 'timer',
    })

    const calls = (await readFile(invocationsLog, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as string[])
    expect(calls).toEqual([
      ['agentapi', 'send-message', 'conv-agy-exe', 'hello'],
      ['agentapi', 'new-conversation', 'start new'],
    ])
  })
})
