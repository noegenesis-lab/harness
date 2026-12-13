import { dirname, join } from 'node:path'
import { truncatePreview } from '../domain/delegation-turns.js'
import { DEFAULT_DELEGATION_PREVIEW_CHARS, type DelegationRecord } from '../domain/types.js'
import type { FileSystemPort, Logger } from './ports.js'

export interface ReadDelegationOutputResult {
  readonly delegationId: string
  readonly turnIndex: number
  readonly content: string
  readonly fromFile: boolean
  readonly outputFilePath?: string
}

/**
 * Cohesive internal store for delegation turn output preview truncation, spill-to-disk,
 * and full output retrieval.
 */
export class DelegationOutputStore {
  constructor(
    private readonly fs: FileSystemPort,
    private readonly logger: Logger,
    private readonly maxPreviewChars = DEFAULT_DELEGATION_PREVIEW_CHARS,
    private readonly outputsDir?: string,
  ) {}

  async captureTurnOutput(
    delegationId: string,
    turnIndex: number,
    fullText: string,
  ): Promise<{ readonly preview: string; readonly outputFilePath?: string }> {
    const { preview, truncated } = truncatePreview(fullText, this.maxPreviewChars)
    if (!truncated) {
      return { preview }
    }
    const baseDir = this.outputsDir ?? join(dirname(this.fs.defaultScriptsDir()), 'delegations')
    const candidatePath = join(baseDir, delegationId, `turn-${turnIndex}.txt`)
    try {
      await this.fs.writeFile(candidatePath, fullText)
      return { preview, outputFilePath: candidatePath }
    } catch (error: unknown) {
      this.logger.warn(
        `Failed to persist full delegation output to "${candidatePath}": ${error instanceof Error ? error.message : String(error)}`,
      )
      return { preview }
    }
  }

  async readOutput(
    record: DelegationRecord,
    turnIndex?: number,
  ): Promise<ReadDelegationOutputResult> {
    if (record.turns.length === 0) {
      throw new Error(`Delegation "${record.id}" has no recorded turns`)
    }
    const turn =
      turnIndex === undefined
        ? record.turns[record.turns.length - 1]
        : record.turns.find((t) => t.turnIndex === turnIndex)
    if (turn === undefined) {
      throw new Error(`Turn ${turnIndex} not found on delegation "${record.id}"`)
    }
    if (turn.outputFilePath !== undefined) {
      const content = await this.fs.readFile(turn.outputFilePath)
      return {
        delegationId: record.id,
        turnIndex: turn.turnIndex,
        content,
        fromFile: true,
        outputFilePath: turn.outputFilePath,
      }
    }
    return {
      delegationId: record.id,
      turnIndex: turn.turnIndex,
      content: turn.outputPreview ?? '',
      fromFile: false,
    }
  }
}
