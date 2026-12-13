import { parseDelegationRecord } from './delegation-schema.js'
import {
  parseRuleRecord,
  parseScriptRecord,
  parseStagedContextRecord,
  parseStreamSourceRecord,
} from './wakeup-schema.js'

export { parseDelegationRecord } from './delegation-schema.js'
export {
  parseContextProviderBinding,
  parseRuleDriver,
  parseRuleLimits,
  parseRuleRecord,
  parseRuleTarget,
  parseScriptRecord,
  parseScriptRef,
  parseScriptSource,
  parseStagedContextRecord,
  parseStreamSourceRecord,
} from './wakeup-schema.js'

export interface SchemaValidator<T> {
  parse(value: unknown): T
  safeParse(value: unknown): { success: true; data: T } | { success: false; error: Error }
}

function makeValidator<T>(fn: (value: unknown) => T): SchemaValidator<T> {
  return {
    parse: fn,
    safeParse(value: unknown) {
      try {
        return { success: true, data: fn(value) }
      } catch (error: unknown) {
        return {
          success: false,
          error: error instanceof Error ? error : new Error(String(error)),
        }
      }
    },
  }
}

export const scriptRecordValidator = makeValidator(parseScriptRecord)
export const streamSourceRecordValidator = makeValidator(parseStreamSourceRecord)
export const ruleRecordValidator = makeValidator(parseRuleRecord)
export const stagedContextRecordValidator = makeValidator(parseStagedContextRecord)
export const delegationRecordValidator = makeValidator(parseDelegationRecord)
