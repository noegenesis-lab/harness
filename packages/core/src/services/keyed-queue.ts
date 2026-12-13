/**
 * Per-key FIFO async serializer.
 * Returns the tracked promise directly (never leaving detached `.finally()` chains
 * that could trigger unhandled rejections) and auto-evicts idle keys.
 */
export class KeyedQueue {
  private readonly chains = new Map<string, Promise<unknown>>()

  enqueue<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(key) ?? Promise.resolve()
    const run = prev.then(
      () => fn(),
      () => fn(),
    )
    const tracked = run.finally(() => {
      if (this.chains.get(key) === tracked) {
        this.chains.delete(key)
      }
    })
    this.chains.set(key, tracked)
    return tracked
  }

  has(key: string): boolean {
    return this.chains.has(key)
  }

  keys(): IterableIterator<string> {
    return this.chains.keys()
  }

  async drainAll(): Promise<void> {
    while (this.chains.size > 0) {
      await Promise.allSettled([...this.chains.values()])
    }
  }
}
