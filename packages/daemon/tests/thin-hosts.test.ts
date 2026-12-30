import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DaemonHostConnection,
  type DelegationDriver,
  type DelegationSessionHandle,
  type DelegationTurnResult,
  requestDaemon,
} from '@noegenesis/harness-core'
import { afterEach, describe, expect, it } from 'vitest'
import { startCentralDaemon } from '../src/index.js'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

function createFakeDriver(harness: 'pi' | 'agy' | 'dsh' | 'codex' | 'custom') {
  const spawned: Array<{
    sent: string[]
    settle(res: DelegationTurnResult): void
  }> = []
  const driver: DelegationDriver = {
    harness,
    async spawn(req) {
      const rec = {
        sent: [] as string[],
        settle(res: DelegationTurnResult) {
          req.onTurnSettled(res)
        },
      }
      spawned.push(rec)
      const handle: DelegationSessionHandle = {
        remoteSessionId: `${harness}-r-${spawned.length}`,
        async send(message) {
          rec.sent.push(message)
        },
        async abort() {},
        async close() {},
      }
      return handle
    },
  }
  return { driver, spawned }
}

describe('thin host reverse-RPC bridge', () => {
  it('routes wakeup and inject reverse RPCs to connected hosts and unregisters on close', async () => {
    const dir = await makeTempDir('noema-thin-host-')
    const piFake = createFakeDriver('pi')
    const daemon = await startCentralDaemon({
      paths: { dataDir: dir },
      http: false,
      drivers: [piFake.driver],
      delegationConfig: { defaultCwd: dir },
    })

    const receivedWakeups: Array<{ sessionId: string; mode: string; text: string }> = []
    const receivedInjects: Array<{ sessionId: string; text: string }> = []

    const hostConn = new DaemonHostConnection(daemon.paths.socketPath, 'pi-main', {
      async inject(sessionId, text) {
        receivedInjects.push({ sessionId, text })
        return { delivered: true, sessionId }
      },
      async wakeup(sessionId, mode, text) {
        receivedWakeups.push({ sessionId, mode, text })
        return { sessionId }
      },
    })

    try {
      await hostConn.connect()
      const health1 = await requestDaemon<{ connectedHosts: string[] }>(daemon.paths.socketPath, {
        method: 'health',
      })
      expect(health1.connectedHosts).toEqual(['pi-main'])

      // Spawn a child via persistent host connection (simulating Pi calling delegate_spawn)
      const spawned = await hostConn.request<{ delegationId: string; callerHost?: string }>(
        'tool/call',
        {
          name: 'delegate_spawn',
          args: { harness: 'pi', name: 'helper', prompt: 'run check' },
          sessionId: 'pi-sess-1',
          callerHost: 'pi',
        },
      )
      expect(spawned.callerHost).toBe('pi')

      // Child settles -> central daemon pushes reverse `host/dispatch` wakeup back to Pi
      piFake.spawned[0]?.settle({ ok: true, text: 'helper finished' })
      await new Promise((r) => setTimeout(r, 60))

      expect(receivedWakeups).toHaveLength(1)
      expect(receivedWakeups[0]?.sessionId).toBe('pi-sess-1')
      expect(receivedWakeups[0]?.mode).toBe('followup')
      expect(receivedWakeups[0]?.text).toContain('helper finished')

      // Stateless proxy calls (simulating agy/codex Hooks)
      await requestDaemon(daemon.paths.socketPath, {
        method: 'session/turn-end',
        params: { sessionId: 'pi-sess-1' },
      })

      // Direct rule inject over reverse RPC
      await daemon.dispatcher.inject({ kind: 'session', sessionId: 'pi-sess-1' }, 'non-waking', {
        ruleId: 'r-1',
        ruleName: 'inject test',
        triggerKind: 'event',
      })
      expect(receivedInjects).toEqual([{ sessionId: 'pi-sess-1', text: 'non-waking' }])

      // Closing host connection automatically unregisters it from daemon
      hostConn.close()
      await new Promise((r) => setTimeout(r, 40))
      const health2 = await requestDaemon<{ connectedHosts: string[] }>(daemon.paths.socketPath, {
        method: 'health',
      })
      expect(health2.connectedHosts).toEqual([])
    } finally {
      hostConn.close()
      await daemon.stop()
    }
  })
})
