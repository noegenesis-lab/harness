import { asArgvArray, asEnumValue, asRecord } from '../domain/parse-utils.js'
import {
  parseContextProviderBinding,
  parseRuleDriver,
  parseRuleLimits,
  parseRuleTarget,
  parseScriptRef,
} from '../domain/schema.js'
import type {
  ContextEventInput,
  ContextProviderBinding,
  RuleDriver,
  RuleTarget,
} from '../domain/types.js'
import type {
  RuleCompactEvaluation,
  RuleSummary,
  RuleView,
  WakeupService,
} from '../services/wakeup-service.js'
import {
  bindToolHandlers,
  type CanonicalToolSpec,
  RULE_STATUS_VALUES,
  SCRIPT_KIND_VALUES,
  STREAM_PARSE_MODE_VALUES,
  type ToolExecutionContext,
  wakeupToolMetadata,
} from './tool-metadata.js'

export type {
  CanonicalToolSpec,
  JsonSchemaScalar,
  JsonSchemaType,
  ToolExecutionContext,
  ToolJsonSchemaNode,
  ToolMetadata,
} from './tool-metadata.js'

function resolveDefaultTarget(rawTarget: unknown, sessionId?: string): RuleTarget {
  if (rawTarget !== undefined) {
    return parseRuleTarget(rawTarget)
  }
  if (sessionId === undefined || sessionId.trim().length === 0) {
    throw new Error('target is required when no active calling session is present')
  }
  return { kind: 'session', sessionId }
}

function toRuleSummary(rule: RuleView): RuleSummary {
  const last = rule.lastEvaluation
  const lastEvaluation: RuleCompactEvaluation | undefined =
    last === undefined
      ? undefined
      : {
          evaluatedAt: last.evaluatedAt,
          ok: last.ok,
          wokeUp: last.wokeUp,
          ...(last.action === undefined ? {} : { action: last.action }),
          ...(last.suppressedReason === undefined
            ? {}
            : { suppressedReason: last.suppressedReason }),
          ...(last.error === undefined ? {} : { error: last.error }),
        }
  return {
    id: rule.id,
    name: rule.name,
    status: rule.status,
    target: rule.target,
    driverKinds: rule.drivers.map((d) => d.kind),
    stagedContextCount: rule.stagedContextCount,
    waitingForTurnEnd: rule.waitingForTurnEnd,
    updatedAt: rule.updatedAt,
    ...(rule.nextRunAt === undefined ? {} : { nextRunAt: rule.nextRunAt }),
    ...(lastEvaluation === undefined ? {} : { lastEvaluation }),
  }
}

/**
 * Builds the six canonical host-agnostic agent tools backed by `WakeupService`.
 * Host adapters (DSH, Pi, MCP/Antigravity, Codex) wrap these specs without duplicating validation logic.
 */
export function createWakeupToolSpecs(service: WakeupService): readonly CanonicalToolSpec[] {
  return bindToolHandlers(wakeupToolMetadata, {
    async wakeup_script_manage(rawArgs) {
      const args = asRecord(rawArgs, 'args')
      const action = String(args.action)
      if (action === 'list') {
        return { scripts: service.listScripts() }
      }
      if (action === 'read') {
        if (typeof args.id !== 'string') throw new Error('id is required for action=read')
        return service.readScriptContent(args.id)
      }
      if (action === 'delete') {
        if (typeof args.id !== 'string') throw new Error('id is required for action=delete')
        return { id: args.id, deleted: await service.deleteScript(args.id) }
      }
      if (action === 'save') {
        if (typeof args.name !== 'string' || args.name.trim().length === 0) {
          throw new Error('name is required for action=save')
        }
        const kind = asEnumValue(args.kind ?? 'combined', SCRIPT_KIND_VALUES, 'kind')
        const script = await service.saveScript({
          name: args.name,
          kind,
          ...(typeof args.id === 'string' ? { id: args.id } : {}),
          ...(typeof args.description === 'string' ? { description: args.description } : {}),
          ...(typeof args.content === 'string' ? { content: args.content } : {}),
          ...(typeof args.path === 'string' ? { path: args.path } : {}),
          ...(typeof args.extension === 'string' ? { extension: args.extension } : {}),
          ...(typeof args.runtime === 'string' ? { runtime: args.runtime } : {}),
          ...(typeof args.cwd === 'string' ? { cwd: args.cwd } : {}),
          ...(args.command !== undefined ? { command: asArgvArray(args.command, 'command') } : {}),
          ...(Array.isArray(args.tags) ? { tags: args.tags.map(String) } : {}),
          ...(typeof args.paramsHint === 'string' ? { paramsHint: args.paramsHint } : {}),
        })
        return { script }
      }
      throw new Error(`Unsupported action "${action}"`)
    },

    async wakeup_source_manage(rawArgs) {
      const args = asRecord(rawArgs, 'args')
      const action = String(args.action)
      if (action === 'list') {
        return { sources: service.listStreamSources() }
      }
      if (action === 'get') {
        if (typeof args.id !== 'string') throw new Error('id is required for action=get')
        const source = service.getStreamSource(args.id)
        return source === undefined ? { found: false, id: args.id } : { found: true, source }
      }
      if (action === 'start' || action === 'stop') {
        if (typeof args.id !== 'string') throw new Error(`id is required for action=${action}`)
        const source = await service.setStreamSourceEnabled(args.id, action === 'start')
        return { source }
      }
      if (action === 'delete') {
        if (typeof args.id !== 'string') throw new Error('id is required for action=delete')
        return { id: args.id, deleted: await service.deleteStreamSource(args.id) }
      }
      if (action === 'put') {
        if (typeof args.name !== 'string' || args.name.trim().length === 0) {
          throw new Error('name and non-empty command are required for action=put')
        }
        const command = asArgvArray(args.command, 'command')
        const parseMode =
          args.parseMode === undefined
            ? undefined
            : asEnumValue(args.parseMode, STREAM_PARSE_MODE_VALUES, 'parseMode')
        const source = await service.putStreamSource({
          name: args.name,
          command,
          ...(typeof args.id === 'string' ? { id: args.id } : {}),
          ...(typeof args.description === 'string' ? { description: args.description } : {}),
          ...(typeof args.cwd === 'string' ? { cwd: args.cwd } : {}),
          ...(parseMode === undefined ? {} : { parseMode }),
          ...(typeof args.enabled === 'boolean' ? { enabled: args.enabled } : {}),
          ...(typeof args.restartEnabled === 'boolean'
            ? { restartPolicy: { enabled: args.restartEnabled } }
            : {}),
        })
        return { source }
      }
      throw new Error(`Unsupported action "${action}"`)
    },

    async wakeup_rule_put(rawArgs, context: ToolExecutionContext) {
      const args = asRecord(rawArgs, 'args')
      if (typeof args.name !== 'string' || args.name.trim().length === 0) {
        throw new Error('name is required')
      }
      const triggerObj = asRecord(args.trigger, 'trigger')
      const triggerRef = parseScriptRef(triggerObj.ref, 'trigger.ref')
      const triggerParams =
        triggerObj.params === undefined ? undefined : asRecord(triggerObj.params, 'trigger.params')

      if (!Array.isArray(args.drivers)) {
        throw new Error('drivers must be an array')
      }
      const drivers: RuleDriver[] = args.drivers.map((d, i) => parseRuleDriver(d, `drivers[${i}]`))

      const contextProviders: ContextProviderBinding[] | undefined =
        args.contextProviders === undefined
          ? undefined
          : Array.isArray(args.contextProviders)
            ? args.contextProviders.map((item, i) =>
                parseContextProviderBinding(item, `contextProviders[${i}]`),
              )
            : (() => {
                throw new Error('contextProviders must be an array')
              })()

      const target = resolveDefaultTarget(args.target, context.sessionId)
      const state = args.state === undefined ? undefined : asRecord(args.state, 'state')
      const limits = args.limits === undefined ? undefined : parseRuleLimits(args.limits)

      const rule = await service.putRule({
        name: args.name,
        target,
        trigger: {
          ref: triggerRef,
          ...(triggerParams === undefined ? {} : { params: triggerParams }),
        },
        drivers,
        ...(typeof args.id === 'string' ? { id: args.id } : {}),
        ...(typeof args.description === 'string' ? { description: args.description } : {}),
        ...(contextProviders === undefined ? {} : { contextProviders }),
        ...(state === undefined ? {} : { state }),
        ...(limits === undefined ? {} : { limits }),
        ...(typeof args.enabled === 'boolean' ? { enabled: args.enabled } : {}),
      })
      return { rule }
    },

    async wakeup_rule_list(rawArgs) {
      const args = asRecord(rawArgs, 'args')
      if (args.id !== undefined) {
        if (typeof args.id !== 'string') {
          throw new Error('id must be a string')
        }
        const rule = service.getRule(args.id)
        return rule === undefined ? { found: false, id: args.id } : { found: true, rule }
      }

      const status =
        args.status === undefined
          ? undefined
          : asEnumValue(args.status, RULE_STATUS_VALUES, 'status')
      if (args.includeCompleted !== undefined && typeof args.includeCompleted !== 'boolean') {
        throw new Error('includeCompleted must be a boolean')
      }
      const includeCompleted = args.includeCompleted === true
      let limit: number | undefined
      if (args.limit !== undefined) {
        if (typeof args.limit !== 'number' || !Number.isInteger(args.limit) || args.limit <= 0) {
          throw new Error('limit must be a positive integer')
        }
        limit = args.limit
      }
      if (args.full !== undefined && typeof args.full !== 'boolean') {
        throw new Error('full must be a boolean')
      }
      const full = args.full === true

      const allRules = service.listRules()
      const filtered =
        status !== undefined
          ? allRules.filter((rule) => rule.status === status)
          : includeCompleted
            ? allRules
            : allRules.filter((rule) => rule.status !== 'completed')
      const totalCount = filtered.length
      const truncated = limit !== undefined && filtered.length > limit
      const sliced = truncated ? filtered.slice(0, limit) : filtered
      const rules = full ? sliced : sliced.map(toRuleSummary)
      return {
        rules,
        totalCount,
        ...(truncated ? { truncated: true } : {}),
      }
    },

    async wakeup_rule_control(rawArgs) {
      const args = asRecord(rawArgs, 'args')
      const id = String(args.id)
      const action = String(args.action)
      if (action === 'pause') return { rule: await service.pauseRule(id) }
      if (action === 'resume') return { rule: await service.resumeRule(id) }
      if (action === 'delete') return { id, deleted: await service.deleteRule(id) }
      if (action === 'run_now') return { id, evaluation: await service.runRuleNow(id) }
      throw new Error(`Unsupported action "${action}"`)
    },

    async wakeup_rule_test(rawArgs, context: ToolExecutionContext) {
      const args = asRecord(rawArgs, 'args')
      if (typeof args.id !== 'string') throw new Error('id is required')
      const incomingEvents: ContextEventInput[] | undefined = Array.isArray(args.incomingEvents)
        ? args.incomingEvents.map((ev, i) => {
            const obj = asRecord(ev, `incomingEvents[${i}]`)
            return {
              source: typeof obj.source === 'string' ? obj.source : 'dry-run',
              payload: obj.payload ?? obj,
              ...(typeof obj.type === 'string' ? { type: obj.type } : {}),
              ...(typeof obj.dedupeKey === 'string' ? { dedupeKey: obj.dedupeKey } : {}),
              ...(typeof obj.occurredAt === 'string' ? { occurredAt: obj.occurredAt } : {}),
            }
          })
        : undefined
      const overrideParams =
        args.overrideParams === undefined
          ? undefined
          : asRecord(args.overrideParams, 'overrideParams')
      const overrideState =
        args.overrideState === undefined ? undefined : asRecord(args.overrideState, 'overrideState')

      return service.testRule(args.id, {
        ...(incomingEvents === undefined ? {} : { incomingEvents }),
        ...(overrideParams === undefined ? {} : { overrideParams }),
        ...(overrideState === undefined ? {} : { overrideState }),
        ...(context.signal === undefined ? {} : { signal: context.signal }),
      })
    },
  })
}
