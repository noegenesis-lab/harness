import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { DelegationHarness, DelegationService, WakeupService } from '@noegenesis/harness-core'
import { loadDashboardAsset, resolveDefaultPublicDir } from './dashboard-assets.js'
import { summarizeMetrics } from './metrics.js'
import { DEFAULT_HTTP_HOST, DEFAULT_HTTP_PORT } from './paths.js'
import type { DaemonStorageBackend, DaemonTraceStore } from './storage-port.js'
import type { TraceEventType } from './trace-store.js'

export interface DaemonHttpServerOptions {
  readonly host?: string
  readonly port?: number
  readonly publicDir?: string
}

export interface DaemonHttpServerDeps {
  readonly backend: DaemonStorageBackend
  readonly service: WakeupService
  readonly delegation: DelegationService
  readonly traces: DaemonTraceStore
  readonly getConnectedHosts: () => readonly string[]
  readonly options?: DaemonHttpServerOptions
}

const MAX_BODY_BYTES = 1_048_576

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text, 'utf8'),
    'cache-control': 'no-store',
  })
  res.end(text)
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let bytes = 0
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => {
      bytes += chunk.length
      if (bytes > MAX_BODY_BYTES) {
        reject(new Error('Request body exceeds limit'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (raw.length === 0) {
        resolve({})
        return
      }
      try {
        const parsed: unknown = JSON.parse(raw)
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
          reject(new Error('Request body must be a JSON object'))
          return
        }
        resolve(parsed as Record<string, unknown>)
      } catch (error) {
        reject(error instanceof Error ? error : new Error('Invalid JSON body'))
      }
    })
    req.on('error', reject)
  })
}

/**
 * Localhost-only HTTP + SSE API backing dashboard topology inspection,
 * metrics summaries, live trace streaming, and manual operator intervention.
 */
export class DaemonHttpServer {
  private server: Server | undefined
  private url: string | undefined
  private readonly sseClients = new Set<ServerResponse>()

  constructor(private readonly deps: DaemonHttpServerDeps) {}

  getUrl(): string | undefined {
    return this.url
  }

  async start(): Promise<string> {
    const host = this.deps.options?.host ?? DEFAULT_HTTP_HOST
    const port = this.deps.options?.port ?? DEFAULT_HTTP_PORT

    const server = createServer((req, res) => {
      void this.handleRequest(req, res)
    })

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, host, () => {
        server.removeListener('error', reject)
        this.server = server
        const addr = server.address() as AddressInfo | null
        const boundPort = addr?.port ?? port
        this.url = `http://${host}:${boundPort}`
        resolve()
      })
    })
    return this.url ?? `http://${host}:${port}`
  }

  async stop(): Promise<void> {
    for (const res of [...this.sseClients]) {
      res.end()
    }
    this.sseClients.clear()
    const server = this.server
    this.server = undefined
    this.url = undefined
    if (server !== undefined) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
      })
    }
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? 'GET'
    const url = new URL(req.url ?? '/', this.url ?? `http://${DEFAULT_HTTP_HOST}`)
    const pathname = url.pathname

    try {
      if (method === 'GET' && pathname === '/health') {
        const delegations = this.deps.delegation.listDelegations()
        sendJson(res, 200, {
          ok: true,
          pid: process.pid,
          backend: this.deps.backend,
          ruleCount: this.deps.service.listRules().length,
          streamCount: this.deps.service.listStreamSources().length,
          delegationCount: delegations.length,
          activeDelegations: delegations.filter(
            (d) => d.status === 'starting' || d.status === 'running',
          ).length,
          connectedHosts: this.deps.getConnectedHosts(),
          ...(this.url === undefined ? {} : { httpUrl: this.url }),
        })
        return
      }

      if (method === 'GET' && pathname === '/api/state') {
        const delegations = this.deps.delegation.listDelegations()
        sendJson(res, 200, {
          backend: this.deps.backend,
          rules: this.deps.service.listRules(),
          streams: this.deps.service.listStreamSources(),
          delegations,
          metrics: summarizeMetrics(delegations),
          connectedHosts: this.deps.getConnectedHosts(),
        })
        return
      }

      if (method === 'GET' && pathname === '/api/rules') {
        sendJson(res, 200, { rules: this.deps.service.listRules() })
        return
      }

      if (method === 'GET' && pathname === '/api/metrics/summary') {
        sendJson(res, 200, summarizeMetrics(this.deps.delegation.listDelegations()))
        return
      }

      if (method === 'GET' && pathname === '/api/delegations') {
        const rootRunId = url.searchParams.get('rootRunId') ?? undefined
        const groupId = url.searchParams.get('groupId') ?? undefined
        const parentSessionId = url.searchParams.get('parentSessionId') ?? undefined
        const delegations = this.deps.delegation.listDelegations({
          ...(rootRunId === undefined ? {} : { rootRunId }),
          ...(groupId === undefined ? {} : { groupId }),
          ...(parentSessionId === undefined ? {} : { parentSessionId }),
        })
        sendJson(res, 200, { delegations })
        return
      }

      if (method === 'POST' && pathname === '/api/delegations/spawn') {
        const body = await readJsonBody(req)
        const harness = String(body.harness ?? '') as DelegationHarness
        const prompt = String(body.prompt ?? '')
        const parentSessionId =
          typeof body.parentSessionId === 'string' && body.parentSessionId.trim().length > 0
            ? body.parentSessionId
            : 'daemon-ui'
        const spawned = await this.deps.delegation.spawn({
          parentSessionId,
          harness,
          prompt,
          callerHost: typeof body.callerHost === 'string' ? body.callerHost : 'daemon',
          ...(typeof body.name === 'string' ? { name: body.name } : {}),
          ...(typeof body.groupId === 'string' ? { groupId: body.groupId } : {}),
          ...(typeof body.cwd === 'string' ? { cwd: body.cwd } : {}),
          ...(typeof body.model === 'string' ? { model: body.model } : {}),
          ...(typeof body.callerDelegationId === 'string'
            ? { callerDelegationId: body.callerDelegationId }
            : {}),
        })
        sendJson(res, 201, spawned)
        return
      }

      const delegationOutputMatch = /^\/api\/delegations\/([^/]+)\/output$/.exec(pathname)
      if (method === 'GET' && delegationOutputMatch?.[1] !== undefined) {
        const delegationId = decodeURIComponent(delegationOutputMatch[1])
        const turnIndexRaw = url.searchParams.get('turnIndex')
        const offsetRaw = url.searchParams.get('offset')
        const maxCharsRaw = url.searchParams.get('maxChars')
        const tail = url.searchParams.get('tail') === 'true'
        const result = await this.deps.delegation.readOutput(
          delegationId,
          turnIndexRaw !== null ? Number(turnIndexRaw) : undefined,
          {
            ...(offsetRaw !== null ? { offset: Number(offsetRaw) } : {}),
            ...(maxCharsRaw !== null ? { maxChars: Number(maxCharsRaw) } : {}),
            ...(tail ? { tail: true } : {}),
          },
        )
        sendJson(res, 200, result)
        return
      }

      const delegationActionMatch = /^\/api\/delegations\/([^/]+)\/(steer|abort|cancel)$/.exec(
        pathname,
      )
      if (method === 'POST' && delegationActionMatch?.[1] !== undefined) {
        const delegationId = decodeURIComponent(delegationActionMatch[1])
        const action = delegationActionMatch[2]
        if (action === 'abort') {
          sendJson(res, 200, { delegation: await this.deps.delegation.abort(delegationId) })
          return
        }
        if (action === 'cancel') {
          const body = await readJsonBody(req)
          if (body.cascade === true) {
            sendJson(res, 200, await this.deps.delegation.cancelSubtree({ delegationId }))
          } else {
            sendJson(res, 200, { delegation: await this.deps.delegation.close(delegationId, true) })
          }
          return
        }
        const body = await readJsonBody(req)
        const message = typeof body.message === 'string' ? body.message : ''
        const resSend = await this.deps.delegation.send({
          delegationId,
          message,
          mode: 'steer',
        })
        sendJson(res, 200, resSend)
        return
      }

      const delegationGetMatch = /^\/api\/delegations\/([^/]+)$/.exec(pathname)
      if (method === 'GET' && delegationGetMatch?.[1] !== undefined) {
        const delegationId = decodeURIComponent(delegationGetMatch[1])
        const record = this.deps.delegation.getDelegation(delegationId)
        if (record === undefined) {
          sendJson(res, 404, { error: `Delegation "${delegationId}" not found` })
          return
        }
        sendJson(res, 200, { delegation: record })
        return
      }

      const runCancelMatch = /^\/api\/runs\/([^/]+)\/cancel$/.exec(pathname)
      if (method === 'POST' && runCancelMatch?.[1] !== undefined) {
        const rootRunId = decodeURIComponent(runCancelMatch[1])
        sendJson(res, 200, await this.deps.delegation.cancelSubtree({ rootRunId }))
        return
      }

      if (method === 'GET' && pathname === '/api/traces') {
        const rootRunId = url.searchParams.get('rootRunId') ?? undefined
        const delegationId = url.searchParams.get('delegationId') ?? undefined
        const sessionId = url.searchParams.get('sessionId') ?? undefined
        const type = (url.searchParams.get('type') ?? undefined) as TraceEventType | undefined
        const afterSeqRaw = url.searchParams.get('afterSeq')
        const limitRaw = url.searchParams.get('limit')
        const events = this.deps.traces.list({
          ...(rootRunId === undefined ? {} : { rootRunId }),
          ...(delegationId === undefined ? {} : { delegationId }),
          ...(sessionId === undefined ? {} : { sessionId }),
          ...(type === undefined ? {} : { type }),
          ...(afterSeqRaw !== null ? { afterSeq: Number(afterSeqRaw) } : {}),
          ...(limitRaw !== null ? { limit: Number(limitRaw) } : {}),
        })
        sendJson(res, 200, { events })
        return
      }

      if (method === 'GET' && pathname === '/api/events') {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
        })
        res.write(': connected\n\n')
        this.sseClients.add(res)
        const unsubscribe = this.deps.traces.subscribe((event) => {
          if (!res.destroyed && res.writable) {
            res.write(`id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
          }
        })
        const cleanup = () => {
          unsubscribe()
          this.sseClients.delete(res)
        }
        req.once('close', cleanup)
        res.once('close', cleanup)
        return
      }

      if (method === 'GET' && (pathname === '/' || pathname.startsWith('/dashboard/'))) {
        const publicDir = this.deps.options?.publicDir ?? resolveDefaultPublicDir()
        const asset = await loadDashboardAsset(publicDir, pathname)
        if (asset !== undefined) {
          res.writeHead(200, {
            'content-type': asset.contentType,
            'content-length': asset.body.length,
            'cache-control': 'no-store',
          })
          res.end(asset.body)
          return
        }
      }

      sendJson(res, 404, { error: `Not found: ${method} ${pathname}` })
    } catch (error: unknown) {
      sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
    }
  }
}
