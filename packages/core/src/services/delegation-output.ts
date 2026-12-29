import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { truncatePreview } from '../domain/delegation-turns.js'
import {
  DEFAULT_DELEGATION_PREVIEW_CHARS,
  DEFAULT_READ_OUTPUT_MAX_CHARS,
  type DelegationRecord,
} from '../domain/types.js'
import type { FileSystemPort, Logger } from './ports.js'

export interface ReadDelegationOutputOptions {
  readonly offset?: number
  readonly maxChars?: number
  readonly tail?: boolean
}

export interface ReadDelegationOutputResult {
  readonly delegationId: string
  readonly turnIndex: number
  readonly content: string
  readonly fromFile: boolean
  readonly outputFilePath?: string
  readonly totalChars: number
  readonly offset: number
  readonly returnedChars: number
  readonly truncated: boolean
  readonly hasMore: boolean
}

/**
 * Cohesive internal store for delegation turn output preview truncation, spill-to-disk,
 * bounded paginated retrieval, and disk cleanup on prune.
 */
export class DelegationOutputStore {
  constructor(
    private readonly fs: FileSystemPort,
    private readonly logger: Logger,
    private readonly maxPreviewChars = DEFAULT_DELEGATION_PREVIEW_CHARS,
    private readonly outputsDir?: string,
  ) {}

  private resolveBaseDir(): string {
    return this.outputsDir ?? join(dirname(this.fs.defaultScriptsDir()), 'delegations')
  }

  async captureTurnOutput(
    delegationId: string,
    turnIndex: number,
    fullText: string,
  ): Promise<{ readonly preview: string; readonly outputFilePath?: string }> {
    const { preview, truncated } = truncatePreview(fullText, this.maxPreviewChars)
    if (!truncated) {
      return { preview }
    }
    const baseDir = this.resolveBaseDir()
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
    options?: ReadDelegationOutputOptions,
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

    if (
      options?.offset !== undefined &&
      (typeof options.offset !== 'number' ||
        !Number.isInteger(options.offset) ||
        options.offset < 0)
    ) {
      throw new Error('offset must be a non-negative integer')
    }
    if (
      options?.maxChars !== undefined &&
      (typeof options.maxChars !== 'number' ||
        !Number.isInteger(options.maxChars) ||
        options.maxChars <= 0)
    ) {
      throw new Error('maxChars must be a positive integer')
    }

    const maxChars = options?.maxChars ?? DEFAULT_READ_OUTPUT_MAX_CHARS
    const fromFile = turn.outputFilePath !== undefined
    const fullContent = fromFile
      ? await this.fs.readFile(turn.outputFilePath)
      : (turn.outputPreview ?? '')
    const totalChars = fullContent.length

    let offset: number
    let content: string
    if (options?.tail === true) {
      offset = Math.max(0, totalChars - maxChars)
      content = fullContent.slice(offset)
    } else {
      offset = Math.min(options?.offset ?? 0, totalChars)
      content = fullContent.slice(offset, offset + maxChars)
    }

    const returnedChars = content.length
    const hasMore = offset + returnedChars < totalChars
    const truncated = returnedChars < totalChars

    return {
      delegationId: record.id,
      turnIndex: turn.turnIndex,
      content,
      fromFile,
      ...(turn.outputFilePath === undefined ? {} : { outputFilePath: turn.outputFilePath }),
      totalChars,
      offset,
      returnedChars,
      truncated,
      hasMore,
    }
  }

  async cleanupDelegationOutputs(record: DelegationRecord): Promise<number> {
    let removedCount = 0
    const baseDir = resolve(this.resolveBaseDir())
    const isStrictlyInsideBase = (targetPath: string): boolean => {
      const resolvedTarget = resolve(targetPath)
      const rel = relative(baseDir, resolvedTarget)
      return rel.length > 0 && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
    }

    const seenPaths = new Set<string>()
    for (const turn of record.turns) {
      if (turn.outputFilePath !== undefined && turn.outputFilePath.length > 0) {
        seenPaths.add(turn.outputFilePath)
      }
    }

    if (this.fs.removeFile !== undefined) {
      for (const filePath of seenPaths) {
        if (!isStrictlyInsideBase(filePath)) {
          this.logger.warn(
            `Refusing to remove delegation output outside base directory: "${filePath}"`,
          )
          continue
        }
        try {
          const existed = await this.fs.exists(filePath)
          if (existed) {
            await this.fs.removeFile(filePath)
            removedCount += 1
          }
        } catch (error: unknown) {
          this.logger.warn(
            `Failed to remove delegation output "${filePath}": ${error instanceof Error ? error.message : String(error)}`,
          )
        }
      }
    }

    if (this.fs.removeDir !== undefined) {
      const delegationDir = resolve(baseDir, record.id)
      if (isStrictlyInsideBase(delegationDir)) {
        try {
          await this.fs.removeDir(delegationDir)
        } catch (error: unknown) {
          this.logger.warn(
            `Failed to remove delegation output directory "${delegationDir}": ${error instanceof Error ? error.message : String(error)}`,
          )
        }
      }
    }

    return removedCount
  }
}
