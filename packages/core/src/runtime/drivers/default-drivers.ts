import type { DelegationDriver } from '../../services/delegation-ports.js'
import { AgyAcpDriver } from './agy-acp-driver.js'
import { CodexAppServerDriver } from './codex-app-server-driver.js'
import { CustomCliDriver } from './custom-cli-driver.js'
import { DshRpcDriver } from './dsh/dsh-rpc-driver.js'
import { PiRpcDriver } from './pi-rpc-driver.js'

/**
 * Returns the five built-in cross-harness delegation drivers:
 * - `pi` (`pi --mode rpc`)
 * - `agy` (`agy acp --stdio`)
 * - `dsh` (`dsh --profile headless --patch <noema-dsh-rpc>`)
 * - `codex` (`codex app-server`)
 * - `custom` (generic `jsonl` / `oneshot` CLI worker)
 */
export function createDefaultDelegationDrivers(): DelegationDriver[] {
  return [
    new PiRpcDriver(),
    new AgyAcpDriver(),
    new DshRpcDriver(),
    new CodexAppServerDriver(),
    new CustomCliDriver(),
  ]
}
