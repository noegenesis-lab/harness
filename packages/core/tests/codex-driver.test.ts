import { describe, expect, it, vi } from 'vitest'
import { CodexAppServerDriver, type DelegationTurnResult } from '../src/index.js'

const fakeAppServerScript = `
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n')
const threadId = 'thread-1'
let turnId
let sequence = 0

function complete(status, text) {
  send({ method: 'item/completed', params: { threadId: 'foreign', turnId, item: { type: 'agentMessage', text: 'wrong' } } })
  send({ method: 'item/completed', params: { threadId, turnId, item: { type: 'agentMessage', phase: 'commentary', text: 'progress' } } })
  send({ method: 'item/completed', params: { threadId, turnId, item: { type: 'agentMessage', phase: 'final_answer', text } } })
  send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status, error: status === 'failed' ? { message: 'model failed' } : null } } })
}

let buf = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buf += chunk
  let idx = buf.indexOf('\\n')
  while (idx !== -1) {
    const line = buf.slice(0, idx)
    buf = buf.slice(idx + 1)
    idx = buf.indexOf('\\n')
    if (!line.trim()) continue
    const msg = JSON.parse(line)
    if (msg.jsonrpc !== '2.0') {
      if (msg.id != null) send({ jsonrpc: '2.0', id: msg.id, error: { message: 'missing jsonrpc 2.0' } })
      continue
    }
    const { id, method, params, result } = msg
    if (method === 'initialize') {
      send({ jsonrpc: '2.0', id, result: {} })
    } else if (method === 'thread/start' || method === 'thread/resume') {
      if (params.model !== 'test' || params.cwd !== process.cwd()) {
        send({ jsonrpc: '2.0', id, error: { message: 'bad options' } })
        continue
      }
      if (method === 'thread/start' && 'threadId' in params) {
        send({ jsonrpc: '2.0', id, error: { message: 'unexpected threadId on thread/start' } })
        continue
      }
      send({ jsonrpc: '2.0', id, result: { thread: { id: method === 'thread/resume' ? params.threadId : threadId } } })
    } else if (method === 'turn/start') {
      const text = params.input[0].text
      turnId = 'turn-' + (++sequence)
      if (text === 'reject') {
        send({ jsonrpc: '2.0', id, error: { message: 'rejected' } })
        continue
      }
      if (text === 'reject-slow') {
        setTimeout(() => send({ jsonrpc: '2.0', id, error: { message: 'rejected-slow' } }), 40)
        continue
      }
      if (text === 'early-complete') {
        // Send completion BEFORE the turn/start response in the exact same write!
        const batch = [
          JSON.stringify({ method: 'item/completed', params: { threadId, turnId, item: { type: 'agentMessage', phase: 'final_answer', text: 'fast-answer' } } }),
          JSON.stringify({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed', error: null } } }),
          JSON.stringify({ jsonrpc: '2.0', id, result: { turn: { id: turnId, status: 'inProgress' } } }),
        ].join('\\n') + '\\n'
        process.stdout.write(batch)
        continue
      }
      send({ jsonrpc: '2.0', id, result: { turn: { id: turnId, status: 'inProgress' } } })
      if (text === 'hold') continue
      if (text === 'permission') {
        send({ id: 'permit', method: 'item/commandExecution/requestApproval', params: { threadId } })
        continue
      }
      if (text === 'early-exit') {
        console.error('unexpected')
        process.exit(2)
      }
      complete(text === 'failed' ? 'failed' : 'completed', text)
    } else if (id === 'permit') {
      complete('completed', result.decision)
    } else if (method === 'turn/steer' && params.expectedTurnId === turnId) {
      send({ jsonrpc: '2.0', id, result: { turnId } })
      complete('completed', params.input[0].text)
    } else if (method === 'turn/interrupt' && params.turnId === turnId) {
      send({ jsonrpc: '2.0', id, result: {} })
      complete('interrupted', 'aborted')
    }
  }
})
`

async function launch(resumeSessionId?: string) {
  const turns: DelegationTurnResult[] = []
  const onExit = vi.fn()
  const onProgress = vi.fn()
  const driver = new CodexAppServerDriver({
    command: [process.execPath, '-e', fakeAppServerScript],
    requestTimeoutMs: 2_000,
  })
  const handle = await driver.spawn({
    delegationId: 'id',
    cwd: process.cwd(),
    model: 'test',
    ...(resumeSessionId ? { resumeSessionId } : {}),
    onSessionId: vi.fn(),
    onTurnSettled: (result) => turns.push(result),
    onProgress,
    onExit,
  })
  return { handle, turns, onExit, onProgress }
}

describe('CodexAppServerDriver', () => {
  it('filters unrelated threads, interrupts, declines approvals, and drains queued turns in order', async () => {
    const { handle, turns, onProgress, onExit } = await launch()
    try {
      expect(handle.remoteSessionId).toBe('thread-1')
      await handle.send('hold')
      await handle.send('one\u2028two', 'followup')
      await handle.send('permission')
      await handle.abort()
      await vi.waitFor(() => expect(turns).toHaveLength(3))
      expect(turns).toMatchObject([
        { aborted: true, ok: false, hasQueuedTurns: true },
        { ok: true, text: 'one\u2028two', hasQueuedTurns: true },
        { ok: true, text: 'decline', hasQueuedTurns: false },
      ])
      expect(onProgress).toHaveBeenCalledWith('progress')
    } finally {
      await handle.close()
    }
    expect(onExit).not.toHaveBeenCalled()
  })

  it('steers an active resumed turn, replays early completions, and drains queue after turn/start rejection', async () => {
    const { handle, turns } = await launch('thread-1')
    try {
      await handle.send('hold')
      await handle.send('change', 'steer')
      await vi.waitFor(() => expect(turns[0]?.text).toBe('change'))

      // Early turn/completed arriving before turn/start response in the same chunk
      await handle.send('early-complete')
      await vi.waitFor(() => expect(turns[1]?.text).toBe('fast-answer'))

      // Concurrent send queued while turn/start is in flight must still drain if turn/start rejects
      const slowReject = handle.send('reject-slow')
      await handle.send('after-reject')
      await expect(slowReject).rejects.toThrow('rejected-slow')
      await vi.waitFor(() => expect(turns[2]?.text).toBe('after-reject'))

      await expect(handle.send('reject')).rejects.toThrow('rejected')
      await handle.send('failed')
      await vi.waitFor(() => expect(turns[3]).toMatchObject({ ok: false, error: 'model failed' }))
    } finally {
      await handle.close()
    }
  })

  it('reports an unexpected exit exactly once and fails cleanly when binary is missing', async () => {
    const { handle, onExit } = await launch()
    try {
      await handle.send('early-exit')
      await vi.waitFor(() =>
        expect(onExit).toHaveBeenCalledWith(2, null, expect.stringContaining('unexpected')),
      )
      await expect(handle.send('later')).rejects.toThrow('closed')
    } finally {
      await handle.close()
    }
    expect(onExit).toHaveBeenCalledTimes(1)

    const missingDriver = new CodexAppServerDriver({
      command: ['/nonexistent-noema-codex-binary'],
      requestTimeoutMs: 1_000,
    })
    await expect(
      missingDriver.spawn({
        delegationId: 'missing',
        cwd: process.cwd(),
        onSessionId: vi.fn(),
        onTurnSettled: vi.fn(),
        onExit: vi.fn(),
      }),
    ).rejects.toThrow(/exited|ENOENT|EPERM|spawn/)
  })
})
