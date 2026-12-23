import { combineAbortSignals } from "@/lib/connectivity/capacitor-http"

import { OpsError, type Operation, type OperationEvent, type OpsEventStream } from "./client"

interface OperationReader {
  listOperations(options: { limit: number }): Promise<{ items: Operation[] }>
  getOperation(id: string): Promise<Operation>
}

interface OperationStreamClient extends OperationReader {
  streamEvents: OpsEventStream
}

/** Newest operations one read of the history covers. */
export const OPERATION_HISTORY_LIMIT = 100
/** Default 5s while work is in flight: the controller's own event poll runs on a 2s interval. */
const ACTIVE_POLL_MS = 5_000
/** With nothing in flight a read only discovers work started elsewhere. */
const IDLE_POLL_MS = 20_000
const RETRY_MIN_MS = 1_000
const RETRY_MAX_MS = 30_000

const wait = (milliseconds: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, milliseconds))

/** Operation states past which the controller sends no further updates. */
const TERMINAL_STATES: ReadonlySet<Operation["state"]> = new Set([
  "succeeded",
  "failed",
  "rolled_back",
  "rollback_failed",
  "cancelled",
])

export function isTerminalOperation(operation: Pick<Operation, "state">): boolean {
  return TERMINAL_STATES.has(operation.state)
}

/**
 * Read the history once and report what is new or changed against `known`.
 *
 * The list covers work started from any device. An unfinished operation that
 * has already left the newest page is read on its own.
 */
async function reconcileOperations(
  client: OperationReader,
  options: OperationUpdateOptions
): Promise<void> {
  const { signal, onError } = options
  const publish = (operations: Operation[]) =>
    options.onUpdate({
      operations,
      finishedTargets: [
        ...new Set(operations.filter(isTerminalOperation).map((operation) => operation.targetId)),
      ],
    })
  const known = new Map(options.known().map((operation) => [operation.id, operation]))
  const { items } = await client.listOperations({ limit: OPERATION_HISTORY_LIMIT })
  if (signal.aborted) return
  const changed = items.filter((operation) => {
    const before = known.get(operation.id)
    known.delete(operation.id)
    return before?.state !== operation.state || before.updatedAt !== operation.updatedAt
  })
  if (changed.length > 0) publish(changed)
  for (const { id, state } of known.values()) {
    if (isTerminalOperation({ state })) continue
    try {
      const operation = await client.getOperation(id)
      if (signal.aborted) return
      publish([operation])
    } catch (error) {
      if (signal.aborted) return
      // One unreadable operation must not stop the others from updating.
      onError?.(error)
    }
  }
}

export interface OperationUpdate {
  operations: readonly Operation[]
  /** Targets whose work just ended, so what is shown of them is out of date. */
  finishedTargets: readonly string[]
}

interface OperationUpdateOptions {
  signal: AbortSignal
  /** The operations on screen, evaluated fresh on every read. */
  known: () => readonly Operation[]
  onUpdate: (update: OperationUpdate) => void
  /** How updates are arriving, as the controller's answers tell it. */
  onState?: (state: OperationUpdatesState) => void
  onError?: (error: unknown) => void
  sleep?: (milliseconds: number) => Promise<void>
}

/** What the controller will keep refusing until the operator changes the access token. */
function isRefusal(error: unknown): boolean {
  return error instanceof OpsError && (error.status === 401 || error.status === 403)
}

export type OperationUpdatesState =
  | "connecting"
  | "live"
  | "reconnecting"
  /** Re-read on a timer, for the shell that cannot hold a stream open. */
  | "polling"
  /** The controller does not accept this access token. */
  | "refused"

export interface FollowOperationStreamOptions extends OperationUpdateOptions {
  /** Load the initial history once, retrying if the snapshot could not be read. */
  readSnapshot?: () => Promise<number | undefined>
}

/**
 * Hold one event subscription until it ends, and publish each changed operation.
 *
 * Events only name what changed, so the operation itself is read. Reads run
 * beside the subscription, one at a time: events that arrive meanwhile for an
 * operation already waiting are folded into it, so a burst costs one read of
 * the final state instead of a growing queue. `commit` receives the cursor up
 * to which everything has been published, which is where a retry resumes.
 */
async function followEvents(
  client: OperationStreamClient,
  options: FollowOperationStreamOptions & {
    lastEventId: number | undefined
    onOpen: () => void
    commit: (eventId: number) => void
  }
): Promise<void> {
  const attempt = new AbortController()
  const signal = combineAbortSignals(options.signal, attempt.signal)
  /** Operations to read, with the oldest event that asked for it and the newest. */
  const waiting = new Map<string, { first: number; event: OperationEvent }>()
  let newest = options.lastEventId ?? 0
  let reading = false
  let readFailure: { error: unknown } | null = null
  let reads: Promise<void> = Promise.resolve()

  const readWaiting = async () => {
    reading = true
    try {
      for (const [id, { event }] of waiting) {
        waiting.delete(id)
        const operation = await client.getOperation(id)
        if (signal.aborted) return
        // The operation may already be further along than this event, whose own
        // state is what says that nothing more is coming.
        options.onUpdate({
          operations: [operation],
          finishedTargets: isTerminalOperation(event) ? [operation.targetId] : [],
        })
        options.commit(Math.min(newest, ...[...waiting.values()].map(({ first }) => first - 1)))
        if (signal.aborted) return
      }
    } catch (error) {
      readFailure = { error }
      attempt.abort()
    } finally {
      reading = false
    }
  }

  try {
    for await (const event of client.streamEvents({
      lastEventId: options.lastEventId,
      signal,
      onOpen: options.onOpen,
    })) {
      if (signal.aborted) break
      newest = event.id
      const first = waiting.get(event.operationId)?.first ?? event.id
      waiting.set(event.operationId, { first, event })
      if (!reading) reads = readWaiting()
    }
  } catch (error) {
    if (!attempt.signal.aborted) throw error
  } finally {
    // What was announced before the end is still published.
    await reads
  }
  if (readFailure) throw (readFailure as { error: unknown }).error
}

export async function followOperationStream(
  client: OperationStreamClient,
  options: FollowOperationStreamOptions
): Promise<void> {
  const { signal, onState } = options
  const sleep = options.sleep ?? wait
  let lastEventId: number | undefined
  let readSnapshot = options.readSnapshot
  let retryDelay = RETRY_MIN_MS

  onState?.("connecting")
  while (!signal.aborted) {
    let openedAt: number | null = null
    try {
      if (readSnapshot) {
        lastEventId = await readSnapshot()
        if (signal.aborted) return
        readSnapshot = undefined
      }
      await followEvents(client, {
        ...options,
        lastEventId,
        onOpen: () => {
          if (signal.aborted) return
          openedAt = Date.now()
          onState?.("live")
        },
        commit: (eventId) => {
          lastEventId = eventId
          retryDelay = RETRY_MIN_MS
        },
      })
    } catch (error) {
      if (signal.aborted) return
      options.onError?.(error)
      if (isRefusal(error)) {
        onState?.("refused")
        return
      }
    }
    if (signal.aborted) return
    onState?.("reconnecting")

    if (openedAt === null) {
      // Not every path to a controller carries a stream (a proxy in between
      // may refuse or buffer it), so read the history until one opens.
      await reconcileOperations(client, options).catch(() => undefined)
      if (signal.aborted) return
    } else if (Date.now() - openedAt >= retryDelay) {
      // It worked for a while: this is a new interruption, not a failed retry.
      retryDelay = RETRY_MIN_MS
    }
    await sleep(retryDelay)
    retryDelay = Math.min(retryDelay * 2, RETRY_MAX_MS)
  }
}

/**
 * Track operation progress by re-reading the operation history.
 *
 * For the shell whose transport is buffered (Capacitor): a body that never
 * ends never resolves there, so it cannot hold the event stream open.
 */
export async function pollOperationUpdates(
  client: OperationReader,
  options: OperationUpdateOptions
): Promise<void> {
  const { signal } = options
  const sleep = options.sleep ?? wait
  options.onState?.("polling")
  while (!signal.aborted) {
    const active = options.known().some((operation) => !isTerminalOperation(operation))
    await sleep(active ? ACTIVE_POLL_MS : IDLE_POLL_MS)
    if (signal.aborted) return
    try {
      await reconcileOperations(client, options)
    } catch (error) {
      if (signal.aborted) return
      options.onError?.(error)
      if (isRefusal(error)) {
        options.onState?.("refused")
        return
      }
    }
  }
}
