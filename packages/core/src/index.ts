// ---- Domain ----
export { evaluateBuiltinTrigger } from './domain/builtin-triggers.js'
export {
  type ComposeWakeupMessageInput,
  composeWakeupMessage,
} from './domain/context-composer.js'
export {
  type ParsedDecisionResult,
  parseContextProviderOutput,
  parseScriptDecision,
} from './domain/decision.js'
export {
  checkPreEvaluationGuards,
  checkWakeupActionGuards,
  type GuardCheckResult,
  pruneHourlyWakeups,
  pruneWakeupTimestamps,
  shouldPauseOnError,
} from './domain/guards.js'
export { matchesEventSource } from './domain/matching.js'
export {
  computeNextRunAt,
  nextCronOccurrence,
  parseCronExpression,
} from './domain/schedule.js'
export {
  delegationRecordValidator,
  parseContextProviderBinding,
  parseDelegationRecord,
  parseRuleDriver,
  parseRuleLimits,
  parseRuleRecord,
  parseRuleTarget,
  parseScriptRecord,
  parseScriptRef,
  parseScriptSource,
  parseStagedContextRecord,
  parseStreamSourceRecord,
  ruleRecordValidator,
  type SchemaValidator,
  scriptRecordValidator,
  stagedContextRecordValidator,
  streamSourceRecordValidator,
} from './domain/schema.js'
export {
  type BuiltinTriggerId,
  type ContextBlock,
  type ContextEvent,
  type ContextEventInput,
  type ContextProviderBinding,
  type CustomCliProtocol,
  DEFAULT_DELEGATION_NOTIFY_PREVIEW_CHARS,
  DEFAULT_DELEGATION_PREVIEW_CHARS,
  DEFAULT_MAX_STDOUT_BYTES,
  DEFAULT_READ_OUTPUT_MAX_CHARS,
  DEFAULT_TIMEOUT_MS,
  DELEGATION_HARNESSES,
  type DelegationEventPayload,
  type DelegationGroupSummary,
  type DelegationHarness,
  type DelegationNotifyMode,
  type DelegationReceipt,
  type DelegationRecord,
  type DelegationSendMode,
  type DelegationStatus,
  type DelegationSummary,
  type DelegationTurnRecord,
  type DynamicContextInvocation,
  type JsonObject,
  type JsonPrimitive,
  type JsonValue,
  type RuleDriver,
  type RuleEvaluationSummary,
  type RuleLimits,
  type RuleRecord,
  type RuleStatus,
  type RuleTarget,
  type ScriptKind,
  type ScriptRecord,
  type ScriptRef,
  type ScriptSource,
  type StagedContextRecord,
  type StreamParseMode,
  type StreamRestartPolicy,
  type StreamSourceRecord,
  type TriggerKind,
  type TurnMetrics,
  type WakeupAction,
  type WakeupPluginConfig,
  type WakeupScriptDecision,
  type WakeupScriptInput,
} from './domain/types.js'
// ---- Runtime ----
export { AgyAcpDriver, type AgyAcpDriverOptions } from './runtime/drivers/agy-acp-driver.js'
export {
  CodexAppServerDriver,
  type CodexAppServerDriverOptions,
} from './runtime/drivers/codex-app-server-driver.js'
export { CustomCliDriver } from './runtime/drivers/custom-cli-driver.js'
export { createDefaultDelegationDrivers } from './runtime/drivers/default-drivers.js'
export { DshRpcDriver, type DshRpcDriverOptions } from './runtime/drivers/dsh/dsh-rpc-driver.js'
export {
  apply,
  type DshRpcIo,
  inject,
  name,
  runDshRpcServer,
} from './runtime/drivers/dsh/dsh-rpc-plugin.js'
export { PiRpcDriver, type PiRpcDriverOptions } from './runtime/drivers/pi-rpc-driver.js'
export { ChildProcessScriptRunner } from './runtime/execution/child-process-runner.js'
export { ChildProcessStreamFactory } from './runtime/execution/child-process-stream.js'
export {
  type DaemonClientRequest,
  type DaemonDispatchMeta,
  DaemonHostConnection,
  type DaemonHostDispatchHandler,
  type DaemonHostDispatchParams,
  DaemonSocketError,
  requestDaemon,
} from './runtime/ipc/daemon-client.js'
export { LfLineSplitter } from './runtime/stdio/jsonl-stream-parser.js'
export { InMemoryWakeupRepository } from './runtime/storage/in-memory-repo.js'
export { JsonFileWakeupRepository } from './runtime/storage/json-file-repo.js'
export { LocalFileSystemPort } from './runtime/storage/local-file-system.js'
// ---- Services & Ports ----
export type {
  DelegationDriver,
  DelegationDriverSpawnRequest,
  DelegationSessionHandle,
  DelegationTurnResult,
} from './services/delegation-ports.js'
export {
  type CancelSubtreeRequest,
  type CloseManyDelegationsRequest,
  type CloseManyDelegationsResult,
  DelegationService,
  type DelegationServiceConfig,
  type DelegationServiceDeps,
  type PruneDelegationsRequest,
  type PruneDelegationsResult,
  type ReadDelegationOutputOptions,
  type ReadDelegationOutputResult,
  type SendDelegationRequest,
  type SendDelegationResult,
  type SpawnDelegationRequest,
  type SpawnDelegationResult,
  type WaitDelegationRequest,
  type WaitDelegationResult,
} from './services/delegation-service.js'
export {
  type Clock,
  type DelegationRepository,
  type DelegationTargetDispatcher,
  type DispatchMetadata,
  type FileSystemPort,
  type HarnessRepository,
  type Logger,
  noopLogger,
  type ScriptExecutionRequest,
  type ScriptExecutionResult,
  type ScriptRunner,
  type SessionDispatcher,
  type StreamProcessFactory,
  type StreamProcessHandle,
  type StreamSpawnRequest,
  systemClock,
  type WakeupRepository,
  type WakeupStateRepository,
} from './services/ports.js'
export {
  type StreamRuntimeState,
  StreamSourceManager,
  type StreamSourceStatus,
} from './services/stream-manager.js'
export {
  type IngestContextEventResult,
  type PutRuleRequest,
  type PutStreamSourceRequest,
  type RuleCompactEvaluation,
  type RuleSummary,
  type RuleTestDecisionSummary,
  type RuleTestOptions,
  type RuleTestResult,
  type RuleView,
  type SaveScriptRequest,
  type StreamSourceView,
  WakeupService,
  type WakeupServiceDeps,
} from './services/wakeup-service.js'

// ---- Tools ----
export {
  createDelegationToolSpecs,
  createHarnessToolSpecs,
} from './tools/delegation-tool-specs.js'
export {
  type CanonicalToolSpec,
  delegationToolMetadata,
  harnessToolMetadata,
  type JsonSchemaScalar,
  type JsonSchemaType,
  type ToolExecutionContext,
  type ToolJsonSchemaNode,
  type ToolMetadata,
  wakeupToolMetadata,
} from './tools/tool-metadata.js'
export { createWakeupToolSpecs } from './tools/tool-specs.js'
