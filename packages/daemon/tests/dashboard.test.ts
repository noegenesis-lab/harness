import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { computeDagLayout } from '../public/js/dag.js'
import { formatCost, formatDuration, formatTokens } from '../public/js/metrics.js'
import { loadDashboardAsset, resolveDefaultPublicDir, startCentralDaemon } from '../src/index.js'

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

describe('dashboard assets and pure view helpers', () => {
  it('serves allowed dashboard assets and blocks path traversal', async () => {
    const publicDir = resolveDefaultPublicDir()
    const indexAsset = await loadDashboardAsset(publicDir, '/')
    expect(indexAsset?.contentType).toContain('text/html')
    expect(indexAsset?.body.toString('utf8')).toContain('Noema Daemon')

    const cssAsset = await loadDashboardAsset(publicDir, '/dashboard/styles.css')
    expect(cssAsset?.contentType).toContain('text/css')

    const jsAsset = await loadDashboardAsset(publicDir, '/dashboard/js/app.js')
    expect(jsAsset?.contentType).toContain('text/javascript')

    // Reject path traversal, encoded dots, backslashes, null bytes, and unknown extensions.
    expect(await loadDashboardAsset(publicDir, '/dashboard/../../package.json')).toBeUndefined()
    expect(await loadDashboardAsset(publicDir, '/dashboard/%2e%2e/package.json')).toBeUndefined()
    expect(await loadDashboardAsset(publicDir, '/dashboard/..\\package.json')).toBeUndefined()
    expect(await loadDashboardAsset(publicDir, '/dashboard/styles.css\0.png')).toBeUndefined()
    expect(await loadDashboardAsset(publicDir, '/dashboard/index.ts')).toBeUndefined()
  })

  it('computes DAG depth columns, edges, and safe dimensions', () => {
    const layout = computeDagLayout([
      {
        id: 'l1',
        harness: 'agy',
        status: 'running',
        depth: 1,
        createdAt: '2026-12-30T00:00:00.000Z',
        turns: [],
      },
      {
        id: 'l2',
        parentDelegationId: 'l1',
        harness: 'pi',
        status: 'idle',
        depth: 2,
        createdAt: '2026-12-30T00:00:01.000Z',
        turns: [],
      },
      {
        id: 'orphan',
        parentDelegationId: 'missing',
        harness: 'codex',
        status: 'failed',
        depth: 2,
        createdAt: '2026-12-30T00:00:02.000Z',
        turns: [],
      },
    ])
    expect(layout.nodes).toHaveLength(3)
    expect(layout.edges).toHaveLength(1)
    expect(layout.edges[0]?.status).toBe('idle')
    const l1 = layout.nodes.find((n: { data: { id: string } }) => n.data.id === 'l1')
    const l2 = layout.nodes.find((n: { data: { id: string } }) => n.data.id === 'l2')
    expect(l2.x).toBeGreaterThan(l1.x)
  })

  it('formats durations, tokens, and costs cleanly', () => {
    expect(formatDuration(0)).toBe('0ms')
    expect(formatDuration(450)).toBe('450ms')
    expect(formatDuration(2340)).toBe('2.34s')
    expect(formatTokens(120)).toBe('120')
    expect(formatTokens(2500)).toBe('2.5k')
    expect(formatCost(0)).toBe('$0')
    expect(formatCost(0.0012)).toBe('$0.0012')
    expect(formatCost(1.5)).toBe('$1.50')
  })

  it('serves dashboard UI routes on the daemon HTTP server', async () => {
    const dir = await makeTempDir('noema-dash-http-')
    const daemon = await startCentralDaemon({
      paths: { dataDir: dir },
      http: { host: '127.0.0.1', port: 0 },
      drivers: [],
    })
    try {
      const htmlResp = await fetch(`${daemon.httpUrl}/`)
      expect(htmlResp.status).toBe(200)
      expect(htmlResp.headers.get('content-type')).toContain('text/html')
      expect(await htmlResp.text()).toContain('/dashboard/js/app.js')

      const jsResp = await fetch(`${daemon.httpUrl}/dashboard/js/dag.js`)
      expect(jsResp.status).toBe(200)
      expect(jsResp.headers.get('content-type')).toContain('text/javascript')

      const traversalResp = await fetch(`${daemon.httpUrl}/dashboard/%2e%2e/package.json`)
      expect(traversalResp.status).toBe(404)
    } finally {
      await daemon.stop()
    }
  })
})
