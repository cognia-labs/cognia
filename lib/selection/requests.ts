/**
 * The lifecycle of actions the selection toolbar asked the main window to run.
 *
 * Every request has one id and one ending. It can be cancelled, or run out of
 * time, until it commits: from then on it changes something the user keeps, so
 * a late cancel no longer stops it and its real result is what gets reported.
 */

export interface SelectionRequest {
  readonly id: string
  /** Aborts on cancel (`AbortError`) and on the deadline (`TimeoutError`). */
  readonly signal: AbortSignal
  /** Cross the point of no return. Throws when the request already ended. */
  commit(): void
}

/** Whether a request ended because its time was up, not because it was cancelled. */
export function timedOut(signal: AbortSignal): boolean {
  return signal.reason instanceof DOMException && signal.reason.name === "TimeoutError"
}

/** Ids that were answered or cancelled, so a repeated or late message cannot run twice. */
const REMEMBERED_IDS = 256

export class SelectionRequests {
  private readonly active = new Map<string, { controller: AbortController; committed: boolean }>()
  private readonly ended = new Set<string>()

  constructor(private readonly timeoutMs: number) {}

  /**
   * Run `work` as request `id`. Rejects as soon as the request ends early, even
   * when the work itself never notices the signal. Resolves to undefined, without
   * running anything, for an id that was already used or cancelled.
   */
  async run<T>(
    id: string,
    work: (request: SelectionRequest) => Promise<T>
  ): Promise<T | undefined> {
    if (this.active.has(id) || this.ended.has(id)) return undefined
    const controller = new AbortController()
    const { signal } = controller
    const entry = { controller, committed: false }
    this.active.set(id, entry)
    const deadline = setTimeout(
      () => controller.abort(new DOMException("Selection action timed out", "TimeoutError")),
      this.timeoutMs
    )
    const endedEarly = new Promise<never>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true })
    })
    try {
      return await Promise.race([
        work({
          id,
          signal,
          commit() {
            signal.throwIfAborted()
            entry.committed = true
            clearTimeout(deadline)
          },
        }),
        endedEarly,
      ])
    } finally {
      clearTimeout(deadline)
      this.active.delete(id)
      this.remember(id)
    }
  }

  /** Stop a request, or keep one that has not arrived yet from starting. */
  cancel(id: string): void {
    const entry = this.active.get(id)
    if (!entry) this.remember(id)
    else if (!entry.committed) entry.controller.abort()
  }

  /** The account or the window is going away: nothing may continue, committed or not. */
  abortAll(): void {
    for (const { controller } of this.active.values()) controller.abort()
  }

  private remember(id: string): void {
    this.ended.add(id)
    if (this.ended.size > REMEMBERED_IDS) {
      const [oldest] = this.ended
      this.ended.delete(oldest)
    }
  }
}
