import { isTauri } from "@/lib/platform/detect"
import { publishHostEvent } from "@/lib/companion/host-event-publisher"
import { createMutex, type Mutex } from "@cognia/primitives"
import type { MessagePersistOptions } from "@/lib/db/messages"

type RuntimeInvalidationListener = (
  databaseName: string,
  sessionId: string,
  generation: string,
  pending?: boolean
) => (committed: boolean) => void
const runtimeInvalidationListeners = new Set<RuntimeInvalidationListener>()

/** Per-handler cache only; the sessions row remains the write authority. */
export function createTranscriptRuntimeFence(onInvalidated: (sessionId: string) => void) {
  const generations = new Map<
    string,
    { value?: string; rejected?: Set<string | undefined>; pending?: boolean }
  >()
  let listening = false
  let unlistenHost: (() => void) | undefined
  let subscription = 0
  let revisionRefresh = Promise.resolve()
  const listen: RuntimeInvalidationListener = (
    databaseName,
    sessionId,
    generation,
    pending = false
  ) => {
    const key = `${databaseName}:${sessionId}`
    const previous = generations.get(key)
    if (previous?.value === generation) {
      if (!pending) previous.pending = false
      return () => {}
    }
    const next = { value: generation, pending }
    generations.set(key, next)
    while (generations.size > 128) generations.delete(generations.keys().next().value!)
    onInvalidated(sessionId)
    return (committed) => {
      if (generations.get(key) !== next) return
      if (committed) {
        next.pending = false
        return
      }
      // A refused mutation restores the previous generation under a new
      // identity so a cancelled write cannot become eligible again.
      if (previous) generations.set(key, { ...previous })
      else generations.delete(key)
    }
  }
  const receiveRevision = (payload: TranscriptRevisionEvent) => {
    if (
      !payload ||
      typeof payload.databaseName !== "string" ||
      typeof payload.runtimeGeneration !== "string"
    )
      return
    const key = `${payload.databaseName}:${payload.sessionId}`
    if (generations.get(key)?.value === payload.runtimeGeneration) return
    const owner = subscription
    // Cross-window notices may arrive out of order. Refresh from the row once
    // per invalidation, never once per token, rather than trusting notice order.
    revisionRefresh = revisionRefresh
      .catch(() => {})
      .then(async () => {
        const { getDb } = await import("@/lib/db/schema")
        if (!listening || owner !== subscription || getDb().name !== payload.databaseName) return
        const previous = generations.get(key)
        const session = await getDb().sessions.get(payload.sessionId)
        if (!listening || owner !== subscription || getDb().name !== payload.databaseName) return
        if (generations.get(key) !== previous || previous?.pending) return
        const generation = session?.engineSession?.generation
        if (typeof generation === "string" && generations.get(key)?.value !== generation) {
          listen(payload.databaseName!, payload.sessionId, generation)
        }
      })
    void revisionRefresh.catch(() => {})
  }
  const receiveLocalRevision = (event: Event) =>
    receiveRevision((event as CustomEvent<TranscriptRevisionEvent>).detail)
  return {
    async capture(sessionId: string, generation?: string): Promise<MessagePersistOptions> {
      // Lazy subscription avoids leaking React StrictMode's discarded initializer.
      if (!listening) {
        generations.clear()
        runtimeInvalidationListeners.add(listen)
        listening = true
        if (typeof window !== "undefined" && typeof window.addEventListener === "function")
          window.addEventListener(TRANSCRIPT_REVISION_EVENT, receiveLocalRevision)
        if (isTauri()) {
          const owner = ++subscription
          const moduleId = "@tauri-apps/api/event"
          void import(/* webpackIgnore: true */ moduleId)
            .then(async (events) => {
              const release = await events.listen(
                TRANSCRIPT_REVISION_EVENT,
                (event: { payload: TranscriptRevisionEvent }) => receiveRevision(event.payload)
              )
              if (owner !== subscription || !listening) release()
              else unlistenHost = release
            })
            .catch(() => {
              /* The transaction guard remains authoritative offline. */
            })
        }
      }
      const [{ getDb }, { getSession }] = await Promise.all([
        import("@/lib/db/schema"),
        import("@/lib/db/sessions"),
      ])
      const databaseName = getDb().name
      const key = `${databaseName}:${sessionId}`
      let entry = generations.get(key)
      if (!entry) {
        entry = {}
        generations.set(key, entry)
        const session = await getSession(sessionId)
        if (generations.get(key) === entry) entry.value = session?.engineSession?.generation
      }
      if (!entry.pending && entry.value !== generation && !entry.rejected?.has(generation)) {
        // A replacement frame can beat another window's revision notice.
        // Refresh once per rejected identity, never once per stale token.
        const session = await getSession(sessionId)
        if (getDb().name === databaseName && generations.get(key) === entry) {
          const currentGeneration = session?.engineSession?.generation
          if (typeof currentGeneration === "string" && currentGeneration !== entry.value) {
            listen(databaseName, sessionId, currentGeneration)
            entry = generations.get(key)!
          }
          if (entry.value !== generation) {
            const rejected = (entry.rejected ??= new Set())
            rejected.add(generation)
            if (rejected.size > 8) rejected.delete(rejected.values().next().value)
          }
        }
      }
      // Bound closed-pane bookkeeping; eviction fails pending writes closed.
      while (generations.size > 128) generations.delete(generations.keys().next().value!)
      const captured = entry
      return {
        runtimeGeneration: { value: generation },
        shouldPersist: () =>
          getDb().name === databaseName &&
          generations.get(key) === captured &&
          captured.value === generation,
      }
    },
    dispose() {
      runtimeInvalidationListeners.delete(listen)
      listening = false
      subscription++
      unlistenHost?.()
      unlistenHost = undefined
      if (typeof window !== "undefined" && typeof window.removeEventListener === "function")
        window.removeEventListener(TRANSCRIPT_REVISION_EVENT, receiveLocalRevision)
      // Preserve guards already handed to the unmount flush. The DB checks
      // their generation even after this observer has detached.
    },
  }
}

export type TranscriptRuntimeFence = ReturnType<typeof createTranscriptRuntimeFence>

const runtimeLocks = new Map<string, { mutex: Mutex; users: number }>()

/** Serialize runtime hydration with destructive transcript changes, across windows. */
export async function withTranscriptRuntimeLock<T>(
  sessionId: string,
  action: () => Promise<T>
): Promise<T> {
  const { getDb } = await import("@/lib/db/schema")
  const databaseName = getDb().name
  const key = `cognia:transcript-runtime:${databaseName}:${sessionId}`
  const guardedAction = async () => {
    if (getDb().name !== databaseName) {
      throw new Error("Transcript database changed while waiting for runtime lock")
    }
    return action()
  }
  if (typeof navigator !== "undefined" && navigator.locks) {
    return navigator.locks.request(key, guardedAction)
  }
  let entry = runtimeLocks.get(key)
  if (!entry) {
    entry = { mutex: createMutex(), users: 0 }
    runtimeLocks.set(key, entry)
  }
  entry.users++
  try {
    return await entry.mutex.runExclusive(guardedAction)
  } finally {
    if (--entry.users === 0) runtimeLocks.delete(key)
  }
}

/**
 * Stop retained provider context before a destructive transcript mutation.
 * A rewind (`rewind: true`) fences the old runtime the same way but keeps the
 * rewindable conversations: cutting one of them is how it continues.
 */
export async function invalidateTranscriptRuntime(
  sessionId: string,
  options: { rewind?: boolean; assertActive?: () => void } = {}
): Promise<void> {
  const { isStandaloneChatMode } = await import("@/lib/runtime/standalone-mode")
  if (isStandaloneChatMode()) return
  const [
    { closeSession, turnsRunOnPairedHost },
    { getDb },
    { updateEngineSession },
    { mirrorEditGeneration, withInvalidatedTranscript },
  ] = await Promise.all([
    import("@/lib/ai/agent/execution/sidecar-client"),
    import("@/lib/db/schema"),
    import("@/lib/db/sessions"),
    import("@/lib/chat/engine-session"),
  ])
  const databaseName = getDb().name
  const assertScope = () => {
    options.assertActive?.()
    if (getDb().name !== databaseName) throw new Error("Transcript runtime database scope changed")
  }
  assertScope()
  const generation = turnsRunOnPairedHost() ? mirrorEditGeneration() : crypto.randomUUID()
  const settle = [...runtimeInvalidationListeners].map((listener) =>
    listener(databaseName, sessionId, generation, true)
  )
  // A failed close enqueue must refuse the mutation. The event generation
  // fence separately rejects frames already queued by the old runtime.
  try {
    await closeSession(sessionId)
    assertScope()
    // Preserve native resume identities until the matching initialization.
    await updateEngineSession(sessionId, (current) =>
      withInvalidatedTranscript(current, generation, { keepRewindable: options.rewind === true })
    )
  } catch (error) {
    for (const finish of settle) finish(false)
    throw error
  }
  for (const finish of settle) finish(true)
  assertScope()
  for (const listener of runtimeInvalidationListeners) listener(databaseName, sessionId, generation)
  const session = await getDb().sessions.get(sessionId)
  assertScope()
  await publishTranscriptRevision(sessionId, session?.transcriptRevision ?? 0, generation)
}

/** A late initialization must not clear a newer transcript invalidation. */
export async function acknowledgeTranscriptRuntime(
  sessionId: string,
  invalidationId: string
): Promise<void> {
  const [{ updateEngineSession }, { withAcknowledgedTranscript }] = await Promise.all([
    import("@/lib/db/sessions"),
    import("@/lib/chat/engine-session"),
  ])
  await updateEngineSession(
    sessionId,
    (current) => withAcknowledgedTranscript(current, invalidationId),
    { guard: false, touch: false }
  )
}

export const TRANSCRIPT_REVISION_EVENT = "transcript://revision"

/** At most this many turns ride one notice; a write touching more names none. */
export const TRANSCRIPT_REVISION_TURN_KEYS_MAX = 16

export interface TranscriptRevisionEvent {
  sessionId: string
  revision: number
  /**
   * The turns this write changed, as timeline `turnKey`s. Absent when the
   * writer cannot name them (a whole-session clear, a truncate, a branch
   * selection, a row whose turn is implicit, more than
   * {@link TRANSCRIPT_REVISION_TURN_KEYS_MAX}): a reader then treats every
   * turn it holds as possibly changed, as it did before notices named turns.
   * Ids only; the notice still carries no content.
   */
  turnKeys?: string[]
  /** Present for destructive runtime invalidation; scoped across host windows. */
  runtimeGeneration?: string
  databaseName?: string
}

/**
 * The timeline turns that rows written or removed in one transaction belong
 * to, or `undefined` when one of them cannot be named. An explicit `turnKey`
 * names itself; a user row without one anchors its own implicit turn
 * (`turn:<id>`, as `projectTranscriptTimeline` keys it) unless it is being
 * removed, which merges the rows after it into the turn before. Any other row
 * without a key belongs to whichever user row precedes it, which the writer
 * does not know.
 */
export function transcriptTurnKeysOf(
  written: ReadonlyArray<{ id: string; role: string; turnKey?: string }>,
  removed: ReadonlyArray<{ id: string; role: string; turnKey?: string }> = []
): string[] | undefined {
  const keys = new Set<string>()
  for (const [rows, removing] of [
    [written, false],
    [removed, true],
  ] as const) {
    for (const row of rows) {
      if (row.turnKey) keys.add(row.turnKey)
      else if (row.role === "user" && !removing) keys.add(`turn:${row.id}`)
      else return undefined
    }
  }
  if (keys.size === 0 || keys.size > TRANSCRIPT_REVISION_TURN_KEYS_MAX) return undefined
  return [...keys]
}

/**
 * Publish identity, revision and the changed turns' keys; transcript content
 * never enters event logs.
 */
export async function publishTranscriptRevision(
  sessionId: string,
  revision: number,
  runtimeGeneration?: string,
  turnKeys?: readonly string[]
): Promise<void> {
  const payload: TranscriptRevisionEvent = { sessionId, revision }
  if (turnKeys && turnKeys.length > 0 && turnKeys.length <= TRANSCRIPT_REVISION_TURN_KEYS_MAX) {
    payload.turnKeys = [...turnKeys]
  }
  if (runtimeGeneration !== undefined) {
    const { getDb } = await import("@/lib/db/schema")
    payload.runtimeGeneration = runtimeGeneration
    payload.databaseName = getDb().name
  }
  // The headless Node backend shims `window` to the bare Node global, which has no
  // event target; it has no in-process UI listener either (the bridge below
  // reaches paired clients).
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
    window.dispatchEvent(new CustomEvent(TRANSCRIPT_REVISION_EVENT, { detail: payload }))
  }
  // The host-neutral publisher: Tauri `emit` on the desktop, the bridge route
  // in the headless Node backend. Emitting through Tauri alone meant a headless host
  // never told paired clients that a transcript moved, so a reply it kept for
  // a paired browser appeared there only after a reload. Best effort either
  // way: the persisted revision stays authoritative for reconnect.
  await publishHostEvent(TRANSCRIPT_REVISION_EVENT, payload)
}
