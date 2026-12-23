/** One instance per operation and data scope. Keep identifiers, never DOM handles.
 * A version must describe business content, not layout, time labels or order. */
export class LiveList<T> {
  private readonly completed = new Set<string>()

  constructor(private readonly identity: (row: T) => string, private readonly version?: (row: T) => string) {}

  private key(row: T) {
    const id = this.identity(row)
    if (!id) throw new Error('LIST_IDENTITY_REQUIRED')
    return this.version ? JSON.stringify([id, this.version(row)]) : id
  }

  /** Only the current page determines what comes next. */
  observe(rows: readonly T[]): T[] {
    const visible = new Map<string, T>()
    for (const row of rows) {
      const key = this.key(row)
      if (!this.completed.has(key) && !visible.has(key)) visible.set(key, row)
    }
    return [...visible.values()]
  }

  done(row: T) { this.completed.add(this.key(row)) }
  handled(row: T) { return this.completed.has(this.key(row)) }
  recent(limit: number) { return [...this.completed].slice(-limit) }

  /** Read-only retry. Neither writes nor errors (including login and cancellation) are replayed. */
  async rebind(target: T, read: () => Promise<readonly T[]>, signal: AbortSignal, settle?: () => Promise<void>) {
    return readUnique(async () => {
      const rows = await read()
      return rows.filter(row => this.key(row) === this.key(target))
    }, signal, settle)
  }
}

export async function readUnique<T>(readMatches: () => Promise<readonly T[]>, signal: AbortSignal, settle?: () => Promise<void>) {
  for (let attempt = 0; attempt < 2; attempt++) {
    signal.throwIfAborted()
    if (attempt) await settle?.()
    signal.throwIfAborted()
    const matches = await readMatches()
    signal.throwIfAborted()
    if (matches.length === 1) return matches[0]
  }
}
