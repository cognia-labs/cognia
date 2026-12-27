/**
 * Live reads for issue sources.
 *
 * Every source's `list` reads local storage, so its `subscribe` is the same
 * read run under `Dexie.liveQuery`: Dexie records the tables and keys the read
 * touched and runs it again after a write commits to any of them. Dexie 4
 * keeps that record across awaits inside the read, including the dynamic
 * imports some sources use, so a source needs no list of tables of its own.
 * It does so only for a querier declared `async` (it checks the function
 * itself), so `read` is wrapped in one: a plain arrow around an async read
 * can lose the tables read after a nested await, and then never runs again.
 *
 * A source that also reads memory Dexie cannot see (the Agent Team store)
 * passes a `trigger`: when it fires, the live read is restarted, which reads
 * everything again. Triggers that fire in a burst restart it once.
 *
 * A read that throws reaches `observer.error` and ends that live read, so
 * Dexie would never run it again: a fresh one starts after a growing pause, or
 * at once when a trigger fires.
 *
 * `Dexie.liveQuery` delivers nothing where there is no IndexedDB at all, even
 * for a read that touches no table; every shell that renders a board has one.
 */

import Dexie from "dexie"
import type { IssueSourceObserver, UnifiedIssueItem } from "@/types/issues/unified"

/** Calls `notify` whenever the memory a read depends on changes; returns its disposer. */
export type IssueListTrigger = (notify: () => void) => () => void

const RETRY_FIRST_MS = 1_000
const RETRY_MAX_MS = 60_000

/** Runs `start` again after a failed read, waiting twice as long each time. */
export function createReadRetry(start: () => void) {
  let failures = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  const cancel = () => {
    clearTimeout(timer)
    timer = undefined
  }
  return {
    failed() {
      cancel()
      timer = setTimeout(start, Math.min(RETRY_MAX_MS, RETRY_FIRST_MS * 2 ** failures))
      failures += 1
    },
    succeeded() {
      failures = 0
    },
    cancel,
  }
}

export function observeIssueList(
  read: () => Promise<UnifiedIssueItem[]>,
  observer: IssueSourceObserver,
  triggers: readonly IssueListTrigger[] = []
): () => void {
  let closed = false
  let restartQueued = false
  let current: { unsubscribe(): void } | null = null

  const start = () => {
    retry.cancel()
    current?.unsubscribe()
    current = Dexie.liveQuery(async () => read()).subscribe({
      next: (items) => {
        if (closed) return
        retry.succeeded()
        observer.next(items)
      },
      error: (error: unknown) => {
        if (closed) return
        retry.failed()
        observer.error(error)
      },
    })
  }
  const retry = createReadRetry(start)

  const restart = () => {
    if (closed || restartQueued) return
    restartQueued = true
    queueMicrotask(() => {
      restartQueued = false
      if (!closed) start()
    })
  }

  start()
  const stops = triggers.map((trigger) => trigger(restart))

  return () => {
    if (closed) return
    closed = true
    retry.cancel()
    current?.unsubscribe()
    current = null
    for (const stop of stops) stop()
  }
}
