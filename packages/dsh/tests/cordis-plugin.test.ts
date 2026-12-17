import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mountCordisPlugin } from '../src/cordis-plugin.js'
import type {
  DshAgent,
  DshContext,
  DshDomainSpec,
  DshJsonSchemaNode,
  DshKvTable,
  DshStorageDomainHandle,
  DshToolDefinition,
  DshUserMessage,
} from '../src/dsh-host-types.js'
import { apply as dshApply, inject as dshInject } from '../src/index.js'

const ALLOWED_SCHEMA_KEYS = new Set([
  'type',
  'oneOf',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'enum',
  'const',
  'description',
  'title',
  'default',
  'examples',
])

function assertDshJsonSchema(node: DshJsonSchemaNode, path = '$'): void {
  for (const key of Object.keys(node)) {
    expect(ALLOWED_SCHEMA_KEYS.has(key), `Unsupported JSON Schema key ${path}.${key}`).toBe(true)
  }
  if (node.additionalProperties !== undefined) {
    expect(typeof node.additionalProperties).toBe('boolean')
  }
  if (node.properties !== undefined) {
    for (const [k, child] of Object.entries(node.properties)) {
      assertDshJsonSchema(child, `${path}.properties.${k}`)
    }
  }
  if (node.items !== undefined) {
    assertDshJsonSchema(node.items, `${path}.items`)
  }
}

function createMockAgent(sessionId: string) {
  const injected: DshUserMessage[] = []
  const followups: DshUserMessage[] = []
  const steers: DshUserMessage[] = []
  const agent: DshAgent = {
    id: sessionId,
    session: { id: sessionId },
    inject: (m) => injected.push(m),
    followup: (m) => followups.push(m),
    steer: (m) => steers.push(m),
  }
  return { agent, injected, followups, steers }
}

function createMockStorageDomain() {
  const store = new Map<string, Map<string, unknown>>()
  let closed = false

  return {
    get closed() {
      return closed
    },
    async open(spec: DshDomainSpec): Promise<DshStorageDomainHandle> {
      for (const tableName of Object.keys(spec.tables)) {
        if (!store.has(tableName)) store.set(tableName, new Map())
      }
      return {
        table<V>(name: string): DshKvTable<V> {
          const tableSpec = spec.tables[name]
          const map = store.get(name)
          if (tableSpec === undefined || map === undefined) {
            throw new Error(`Unknown table ${name}`)
          }
          return {
            get: (key) => map.get(key) as V | undefined,
            entries: () => map.entries() as IterableIterator<[string, V]>,
            keys: () => map.keys(),
            get size() {
              return map.size
            },
            async put(key, value) {
              // Mirror DSH storageDomain strict schema validation at write/read boundary
              const validated = tableSpec.valueSchema.parse(value)
              map.set(key, validated)
            },
            async delete(key) {
              return map.delete(key)
            },
          }
        },
        async close() {
          closed = true
        },
      }
    },
  }
}

describe('adapters/cordis-plugin & DSH contract compliance', () => {
  let workDir: string

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), 'noema-cordis-test-'))
  })

  afterEach(async () => {
    await rm(workDir, { recursive: true, force: true })
  })

  it('registers DSH-compliant tools, wakes unloaded sessions via sessionController, and cleans up via ctx.effect', async () => {
    const liveAgents = new Map<string, DshAgent>()
    const unloaded = createMockAgent('sess-sleeping')
    const storageDomain = createMockStorageDomain()
    const registeredTools = new Map<string, DshToolDefinition>()
    const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
    const cleanups: Array<() => void | Promise<void>> = []

    const ctx: DshContext = {
      agents: {
        get: (id) => liveAgents.get(id),
        list: () => [...liveAgents.values()],
      },
      tools: {
        register(def) {
          registeredTools.set(def.name, def)
          return () => {
            registeredTools.delete(def.name)
          }
        },
      },
      storageDomain,
      sessionController: {
        async resolveAgent(sessionId) {
          if (sessionId === 'sess-sleeping') {
            liveAgents.set(sessionId, unloaded.agent)
            return { agent: unloaded.agent }
          }
          return { error: new Error(`Unknown session ${sessionId}`) }
        },
      },
      on(event, listener) {
        const list = listeners.get(event) ?? []
        list.push(listener)
        listeners.set(event, list)
        return () => {
          const cur = listeners.get(event) ?? []
          listeners.set(
            event,
            cur.filter((fn) => fn !== listener),
          )
        }
      },
      effect(cb) {
        const res = cb()
        if (typeof res === 'function') cleanups.push(res)
        return () => {}
      },
    }

    const handle = mountCordisPlugin(ctx, { defaultScriptsDir: join(workDir, 'scripts') })
    const service = await handle.ready

    // Every registered tool must conform strictly to DSH JsonSchemaNode & output.render
    expect(registeredTools.size).toBe(9)
    expect(registeredTools.has('delegate_spawn')).toBe(true)
    expect(registeredTools.has('delegate_send')).toBe(true)
    expect(registeredTools.has('delegate_manage')).toBe(true)
    for (const def of registeredTools.values()) {
      assertDshJsonSchema(def.parameters, `${def.name}.parameters`)
      assertDshJsonSchema(def.output.schema, `${def.name}.output`)
      const sample = { ok: true, nested: { count: 1 } }
      const rendered = def.output.render({}, sample)
      expect(rendered[0]?.type).toBe('text')
      expect(rendered[0]?.text).toBe(JSON.stringify(sample))
      expect(rendered[0]?.text).not.toContain('\n  ')
    }

    // Use the Agent tools directly to save a script and create a rule for the sleeping session
    const abort = new AbortController()
    const scriptTool = registeredTools.get('wakeup_script_manage')
    expect(scriptTool).toBeDefined()
    await scriptTool?.execute(
      {
        action: 'save',
        id: 'wake-or-inject',
        name: 'Wake Or Inject',
        kind: 'trigger',
        content: `
          const raw = await new Promise((r) => { let s = ''; process.stdin.on('data', c => s += c); process.stdin.on('end', () => r(s)); });
          const input = JSON.parse(raw);
          const ev = (input.incomingEvents ?? [])[0];
          if (ev?.payload?.urgent) {
            process.stdout.write(JSON.stringify({ action: 'followup', prompt: 'Wake up!' }));
          } else {
            process.stdout.write(JSON.stringify({ action: 'inject', context: 'FYI note' }));
          }
        `,
      },
      { agent: unloaded.agent, signal: abort.signal },
    )

    const ruleTool = registeredTools.get('wakeup_rule_put')
    expect(ruleTool).toBeDefined()
    await ruleTool?.execute(
      {
        id: 'sleep-rule',
        name: 'Sleep Rule',
        trigger: { ref: { kind: 'id', id: 'wake-or-inject' } },
        drivers: [{ kind: 'event', source: 'external' }],
      },
      { agent: unloaded.agent, signal: abort.signal },
    )

    // Non-urgent event when session is unloaded -> inject degrades to stage, session stays UNLOADED!
    await service.ingestContextEvent({ source: 'external', payload: { urgent: false } })
    expect(liveAgents.has('sess-sleeping')).toBe(false)
    expect(unloaded.injected).toHaveLength(0)
    expect(unloaded.followups).toHaveLength(0)
    expect(service.getRule('sleep-rule')?.stagedContextCount).toBe(1)

    // Urgent event -> resolves unloaded session via sessionController and sends followup WITH staged FYI note!
    await service.ingestContextEvent({ source: 'external', payload: { urgent: true } })
    expect(liveAgents.has('sess-sleeping')).toBe(true)
    expect(unloaded.followups).toHaveLength(1)
    expect(unloaded.followups[0]?.content[0]?.text).toContain('Wake up!')
    expect(unloaded.followups[0]?.content[0]?.text).toContain('FYI note')

    // Run Cordis teardown cleanups
    for (const cleanup of cleanups) {
      await cleanup()
    }
    expect(storageDomain.closed).toBe(true)
    expect(registeredTools.size).toBe(0)
  })

  it('declares storageDomain in inject and prevents tool/listener leaks if disposed during open()', async () => {
    expect(dshInject).toContain('storageDomain')

    let resolveOpen: ((handle: DshStorageDomainHandle) => void) | undefined
    let domainClosed = false
    const registeredTools = new Map<string, DshToolDefinition>()
    const cleanups: Array<() => void | Promise<void>> = []

    const ctx: DshContext = {
      agents: { get: () => undefined, list: () => [] },
      tools: {
        register(def) {
          registeredTools.set(def.name, def)
          return () => {
            registeredTools.delete(def.name)
          }
        },
      },
      storageDomain: {
        open() {
          return new Promise<DshStorageDomainHandle>((resolve) => {
            resolveOpen = resolve
          })
        },
      },
      effect(cb) {
        const res = cb()
        if (typeof res === 'function') cleanups.push(res)
        return () => {}
      },
    }

    const handle = mountCordisPlugin(ctx, { defaultScriptsDir: join(workDir, 'scripts') })
    const teardownPromise = Promise.all(cleanups.map((fn) => fn()))

    // Resolve storageDomain.open AFTER teardown has already started
    resolveOpen?.({
      table() {
        throw new Error('unused')
      },
      async close() {
        domainClosed = true
      },
    })

    await expect(handle.ready).rejects.toThrow('disposed')
    await teardownPromise
    expect(domainClosed).toBe(true)
    expect(registeredTools.size).toBe(0)
  })

  it('activates cleanly under a strict Cordis Proxy that forbids un-injected reads and direct property writes', async () => {
    const storageDomain = createMockStorageDomain()
    const registeredTools = new Map<string, DshToolDefinition>()
    const provided = new Map<string, unknown>()
    const cleanups: Array<() => void | Promise<void>> = []
    const injectedCallbacks: Array<{ deps: readonly string[]; cb: (ctx: DshContext) => void }> = []

    const rawCtx: Record<string, unknown> = {
      agents: { get: () => undefined, list: () => [] },
      tools: {
        register(def: DshToolDefinition) {
          registeredTools.set(def.name, def)
          return () => {
            registeredTools.delete(def.name)
          }
        },
      },
      storageDomain,
      get(name: string) {
        return provided.get(name)
      },
      provide(name: string, value: unknown) {
        provided.set(name, value)
        return () => {
          provided.delete(name)
        }
      },
      inject(deps: readonly string[], cb: (ctx: DshContext) => void) {
        injectedCallbacks.push({ deps, cb })
        return () => {}
      },
      on() {
        return () => {}
      },
      effect(cb: () => void | (() => void | Promise<void>)) {
        const res = cb()
        if (typeof res === 'function') cleanups.push(res)
        return () => {}
      },
    }

    const allowedReadProps = new Set([
      ...dshInject,
      'get',
      'provide',
      'inject',
      'on',
      'effect',
      'logger',
    ])

    const strictProxy = new Proxy(rawCtx, {
      get(target, prop, receiver) {
        if (typeof prop === 'string' && !allowedReadProps.has(prop)) {
          throw new Error(`cannot get property "${prop}" without inject`)
        }
        return Reflect.get(target, prop, receiver)
      },
      set(_target, prop) {
        throw new Error(`cannot set property "${String(prop)}" without provide`)
      },
    }) as unknown as DshContext

    await dshApply(strictProxy, { defaultScriptsDir: join(workDir, 'scripts') })

    expect(registeredTools.size).toBe(9)
    expect(provided.has('wakeup')).toBe(true)
    expect(provided.has('delegation')).toBe(true)
    expect(injectedCallbacks).toHaveLength(1)
    expect(injectedCallbacks[0]?.deps).toEqual(['sessionController'])

    for (const cleanup of cleanups) {
      await cleanup()
    }
    expect(provided.has('wakeup')).toBe(false)
    expect(registeredTools.size).toBe(0)
    expect(storageDomain.closed).toBe(true)
  })
})
