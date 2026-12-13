import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createConnection, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const cliPath = fileURLToPath(new URL('../dist/cli.js', import.meta.url))

async function canConnectUnixSocket(): Promise<boolean> {
  const probeDir = await mkdtemp(join(tmpdir(), 'noema-probe-'))
  const sock = join(probeDir, 'probe.sock')
  const server = createServer()
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(sock, () => resolve())
    })
    return await new Promise<boolean>((resolve) => {
      const client = createConnection(sock)
      client.once('connect', () => {
        client.destroy()
        resolve(true)
      })
      client.once('error', () => {
        client.destroy()
        resolve(false)
      })
    })
  } catch {
    return false
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve())).catch(() => {})
    await rm(probeDir, { recursive: true, force: true })
  }
}

describe('noema-codex CLI', () => {
  it('fails open on hook commands when daemon is offline or stdin is malformed', async () => {
    if (!existsSync(cliPath)) return
    const dir = await mkdtemp(join(tmpdir(), 'noema-codex-offline-'))
    const env = { ...process.env, NOEMA_CODEX_DIR: dir }
    try {
      const offline = spawnSync(process.execPath, [cliPath, 'hook'], {
        env,
        input: JSON.stringify({ hook_event_name: 'Stop', session_id: 'thread-offline' }),
        encoding: 'utf8',
        timeout: 3_000,
      })
      expect(offline.status, offline.stderr).toBe(0)
      expect(JSON.parse(offline.stdout)).toEqual({})

      const malformed = spawnSync(process.execPath, [cliPath, 'hook'], {
        env,
        input: 'not-json',
        encoding: 'utf8',
        timeout: 3_000,
      })
      expect(malformed.status, malformed.stderr).toBe(0)
      expect(JSON.parse(malformed.stdout)).toEqual({})
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('recovers stale sockets and shares rules between MCP and hook commands', async () => {
    if (!existsSync(cliPath) || !(await canConnectUnixSocket())) return
    const dir = await mkdtemp(join(tmpdir(), 'noema-codex-cli-'))
    const env = { ...process.env, NOEMA_CODEX_DIR: dir }
    // Plant a stale host.sock file to verify startup recovery
    await writeFile(join(dir, 'host.sock'), '')
    const daemon = spawn(process.execPath, [cliPath, 'daemon'], { env })
    const closed = once(daemon, 'close')
    const run = (command: string, payload: object) => {
      const result = spawnSync(process.execPath, [cliPath, command], {
        env,
        input: `${JSON.stringify(payload)}\n`,
        encoding: 'utf8',
        timeout: 3_000,
      })
      expect(result.status, result.stderr).toBe(0)
      return JSON.parse(result.stdout)
    }
    try {
      const [startup] = await once(daemon.stderr, 'data')
      expect(String(startup)).toContain('Daemon listening')
      const result = run('mcp', {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'wakeup_rule_put',
          _meta: { 'x-codex-turn-metadata': { thread_id: 'test' } },
          arguments: {
            name: 'continue-once',
            drivers: [{ kind: 'turn_end' }],
            trigger: {
              ref: {
                kind: 'command',
                command: [
                  process.execPath,
                  '-e',
                  "console.log(JSON.stringify({action:'followup',prompt:'test continuation',deactivate:true}))",
                ],
              },
            },
          },
        },
      })
      expect(JSON.parse(result.result.content[0].text).rule.target.sessionId).toBe('test')
      const stop = { hook_event_name: 'Stop', session_id: 'test' }
      expect(run('hook', stop)).toMatchObject({
        decision: 'block',
        reason: expect.stringContaining('test continuation'),
      })
      expect(run('hook', stop)).toEqual({})
    } finally {
      daemon.kill('SIGTERM')
      await closed
      await rm(dir, { recursive: true, force: true })
    }
  })
})
