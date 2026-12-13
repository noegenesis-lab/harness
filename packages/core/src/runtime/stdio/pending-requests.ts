interface PendingEntry<Result> {
  readonly label: string
  readonly resolve: (value: Result) => void
  readonly reject: (error: Error) => void
  readonly timer: ReturnType<typeof setTimeout>
}

export interface RegisterPendingOptions {
  readonly timeoutMs: number
  readonly timeoutMessage: string
  readonly onTimeout?: () => void
}

/**
 * Tracks in-flight RPC requests with unref'd per-request deadlines and bulk rejection on exit.
 */
export class PendingRequests<Id extends string | number, Result> {
  private readonly entries = new Map<Id, PendingEntry<Result>>()

  register(
    id: Id,
    label: string,
    options: RegisterPendingOptions,
    send: () => void,
  ): Promise<Result> {
    return new Promise<Result>((resolve, reject) => {
      const timer = setTimeout(() => {
        const entry = this.entries.get(id)
        if (entry === undefined) return
        this.entries.delete(id)
        entry.reject(new Error(options.timeoutMessage))
        options.onTimeout?.()
      }, options.timeoutMs)
      timer.unref?.()

      this.entries.set(id, { label, resolve, reject, timer })
      try {
        send()
      } catch (error: unknown) {
        clearTimeout(timer)
        this.entries.delete(id)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  resolve(id: Id, result: Result): boolean {
    const entry = this.entries.get(id)
    if (entry === undefined) return false
    clearTimeout(entry.timer)
    this.entries.delete(id)
    entry.resolve(result)
    return true
  }

  reject(id: Id, error: Error): boolean {
    const entry = this.entries.get(id)
    if (entry === undefined) return false
    clearTimeout(entry.timer)
    this.entries.delete(id)
    entry.reject(error)
    return true
  }

  getLabel(id: Id): string | undefined {
    return this.entries.get(id)?.label
  }

  rejectAll(reason: string): void {
    for (const [id, entry] of [...this.entries.entries()]) {
      clearTimeout(entry.timer)
      this.entries.delete(id)
      entry.reject(new Error(reason))
    }
  }
}

/**
 * Shared decoder for Pi & DSH acknowledgement frames (`{ type: 'response', id, success, data?, error? }`).
 */
export function settleAckResponse(
  pending: PendingRequests<string, Record<string, unknown> | undefined>,
  record: Record<string, unknown>,
  protocolLabel: string,
): void {
  const id = typeof record.id === 'string' ? record.id : undefined
  if (id === undefined) return
  if (record.success === true) {
    const data =
      typeof record.data === 'object' && record.data !== null
        ? (record.data as Record<string, unknown>)
        : undefined
    pending.resolve(id, data)
  } else {
    const label = pending.getLabel(id) ?? 'command'
    const errMsg =
      typeof record.error === 'string' ? record.error : `${protocolLabel} "${label}" failed`
    pending.reject(id, new Error(errMsg))
  }
}
