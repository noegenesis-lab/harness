import {
  ChildProcessScriptRunner,
  ChildProcessStreamFactory,
  CustomCliDriver,
  type DelegationDriver,
  DelegationService,
  JsonFileWakeupRepository,
  LocalFileSystemPort,
  type Logger,
  PiRpcDriver,
  type WakeupPluginConfig,
  type WakeupRepository,
  WakeupService,
} from '@noegenesis/harness-core'
import { type AgentApiClient, AgySessionDispatcher } from './agy-dispatcher.js'
import { WakeupIpcServer } from './ipc.js'
import { type AgyPaths, resolveAgyPaths } from './paths.js'

export interface AgySidecarOptions extends WakeupPluginConfig {
  readonly paths?: Partial<AgyPaths>
  readonly repository?: WakeupRepository
  readonly agentApi?: AgentApiClient
  readonly delegationDrivers?: readonly DelegationDriver[]
  readonly logger?: Logger
}

export interface AgySidecarHandle {
  readonly paths: AgyPaths
  readonly service: WakeupService
  readonly delegation: DelegationService
  readonly dispatcher: AgySessionDispatcher
  readonly ipc: WakeupIpcServer
  stop(): Promise<void>
}

/**
 * Starts the Antigravity Sidecar daemon: owns the persistent `WakeupService`
 * and `DelegationService` (timers, managed CLI streams, delegated subagents, atomic JSON state)
 * and exposes the local IPC socket.
 */
export async function startAgySidecar(options: AgySidecarOptions = {}): Promise<AgySidecarHandle> {
  const paths = resolveAgyPaths(options.paths)
  const repository =
    options.repository ?? (await JsonFileWakeupRepository.open(paths.stateFilePath))
  const dispatcher = new AgySessionDispatcher(options.agentApi)
  const fsPort = new LocalFileSystemPort(options.defaultScriptsDir ?? paths.scriptsDir)

  const service = new WakeupService({
    repository,
    runner: new ChildProcessScriptRunner(),
    streamFactory: new ChildProcessStreamFactory(),
    dispatcher,
    fs: fsPort,
    config: options,
    ...(options.logger === undefined ? {} : { logger: options.logger }),
  })

  const delegation = new DelegationService({
    repository,
    wakeupService: service,
    fs: fsPort,
    drivers: options.delegationDrivers ?? [new PiRpcDriver(), new CustomCliDriver()],
    ...(options.logger === undefined ? {} : { logger: options.logger }),
  })

  const ipc = new WakeupIpcServer(paths.socketPath, service, dispatcher, delegation)
  await ipc.start()
  await service.start()
  await delegation.start()

  return {
    paths,
    service,
    delegation,
    dispatcher,
    ipc,
    async stop() {
      await ipc.stop()
      await delegation.dispose()
      await service.dispose()
    },
  }
}
