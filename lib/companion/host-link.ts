/**
 * The one writer of a paired client's connection state after its boot.
 *
 * Both companion boots (`WebCompanionBootProvider`, `CompanionBootProvider`)
 * read the Host's manifest, bring the first tables in and go online. What came
 * after used to be decided in several places: the browser published "online"
 * for a recovery whose Host had meanwhile refused the credential, and the
 * phone published it once and never took it back.
 *
 * The state is decided in rounds. A round re-reads the manifest when it may
 * have changed, catches up, and only then says "online". Losing the link ends
 * the round, and a round that has ended publishes nothing, however late its
 * work returns. One round runs at a time.
 *
 * Framework-free: callers inject what a round does and how a state is shown.
 */

import {
  grantScopedConnectionState,
  type RuntimeConnectionState,
} from "@/lib/runtime/operation-availability"
import type { CompanionPlaneHealth, CompanionTransport } from "@/lib/tauri/transport-companion"
import {
  createWakeableSleep,
  hostRefusal,
  hostRetryDelayMs,
  waitForHostManifest,
  type HostRefusal,
  type WakeableSleep,
} from "./host-manifest-retry"

export type PlaneHealthSource = Pick<CompanionTransport, "getPlaneHealth" | "onPlaneHealthChange">

export function asPlaneHealthSource(transport: unknown): PlaneHealthSource | null {
  const candidate = transport as Partial<PlaneHealthSource> | null | undefined
  return typeof candidate?.getPlaneHealth === "function" &&
    typeof candidate.onPlaneHealthChange === "function"
    ? (candidate as PlaneHealthSource)
    : null
}

export interface HostLinkRound {
  /** No round has completed yet: the client still has its first state to read. */
  first: boolean
}

export interface HostLinkOptions {
  planes: PlaneHealthSource
  /**
   * Whether a round needs the event stream open. A browser reads its snapshots
   * behind an open stream so nothing falls between the two. A phone may have a
   * Host it can only call, and stays usable over calls alone.
   */
  requiresEvents: boolean
  /** A workspace-only client follows RPC without reading any mirrored tables. */
  isGrantScoped?: () => boolean
  /** Read and publish the Host's manifest; `false` when it cannot serve this client. */
  loadManifest: (isCancelled: () => boolean) => Promise<boolean>
  /** Bring this client's state up to now. A rejection is retried. */
  catchUp: (round: HostLinkRound) => Promise<void>
  publish: (state: RuntimeConnectionState) => void
  /** Runs after each "online"; a failure here does not take the link down. */
  onOnline?: (round: HostLinkRound) => void | Promise<void>
  /** The Host will not serve this client until something changes on its side. */
  onRefused?: (refusal: HostRefusal) => void
  onUnauthenticated?: () => void
  onRetry?: (failure: { error: unknown; delayMs: number }) => void
  random?: () => number
}

export interface HostLink {
  stop(): void
}

interface RunningRound {
  sleep: WakeableSleep
  /** Between attempts, when this round makes no calls of its own. */
  waiting: boolean
  /** The Host was seen not to answer since the current attempt began. */
  interrupted: boolean
}

export function startHostLink(options: HostLinkOptions): HostLink {
  const { planes, requiresEvents, loadManifest, catchUp, publish, random = Math.random } = options
  let stopped = false
  let health = planes.getPlaneHealth()
  let online = false
  let completed = false
  /** Set by a refusal: only a link that comes back is worth asking again. */
  let halted = false
  let manifestStale = health.rpc !== "unknown" && health.rpc !== "ready"
  let round = 0
  let running: RunningRound | null = null
  /** Manifest reads install and re-cut the Host-state mirror, so they never overlap. */
  let manifestRead: Promise<unknown> = Promise.resolve()

  const readManifest = (isCancelled: () => boolean): Promise<boolean> => {
    const read = manifestRead.then(() => !isCancelled() && loadManifest(isCancelled))
    manifestRead = read.catch(() => undefined)
    return read
  }

  const endRound = () => {
    round++
    running?.sleep.dispose()
    running = null
  }

  const followRpc = () => {
    const state = grantScopedConnectionState(health.rpc)
    online = state === "online"
    if (!online) manifestStale = true
    publish(state)
  }

  const run = async (mine: number, current: RunningRound) => {
    const isOver = () => stopped || round !== mine
    const wait = async (ms: number) => {
      current.waiting = true
      await current.sleep.sleep(ms)
      current.waiting = false
    }
    const onRetry = (error: unknown, delayMs: number) => options.onRetry?.({ error, delayMs })
    // A call has just failed: the Host gets the first wait before it is asked.
    if (health.rpc === "unavailable") await wait(hostRetryDelayMs(0, undefined, random))
    for (let attempt = 0; !isOver(); attempt++) {
      current.interrupted = false
      const context: HostLinkRound = { first: !completed }
      try {
        if (manifestStale) {
          const manifest = await waitForHostManifest({
            load: () => {
              current.interrupted = false
              return readManifest(isOver)
            },
            isCancelled: isOver,
            onRetry: ({ error, delayMs }) => onRetry(error, delayMs),
            sleep: wait,
            random,
          })
          if (manifest.kind === "cancelled") return
          if (manifest.kind === "refused" || !manifest.value) {
            halted = true
            endRound()
            publish("offline")
            if (manifest.kind === "refused") options.onRefused?.(manifest.refusal)
            return
          }
          if (current.interrupted) {
            throw new Error("The Host stopped answering while its manifest was being read")
          }
          manifestStale = false
          if (options.isGrantScoped?.()) {
            running = null
            followRpc()
            return
          }
          if (requiresEvents && health.events !== "ready") {
            running = null
            online = false
            publish("connecting")
            return
          }
        }
        await catchUp(context)
        if (isOver()) return
        if (current.interrupted || health.rpc !== "ready") {
          throw new Error("The Host stopped answering while this client was catching up")
        }
      } catch (error) {
        if (isOver()) return
        manifestStale = true
        const delayMs = hostRetryDelayMs(attempt, hostRefusal(error)?.retryAfterMs, random)
        onRetry(error, delayMs)
        await wait(delayMs)
        continue
      }
      running = null
      completed = true
      online = true
      publish("online")
      try {
        await options.onOnline?.(context)
      } catch (error) {
        onRetry(error, 0)
      }
      return
    }
  }

  const begin = () => {
    halted = false
    running = { sleep: createWakeableSleep(), waiting: false, interrupted: false }
    void run(++round, running)
  }

  const apply = (next: CompanionPlaneHealth) => {
    if (stopped) return
    const previous = health
    health = next
    const cameBack =
      (previous.events !== "ready" && next.events === "ready") ||
      (previous.rpc !== "ready" && next.rpc === "ready")

    if (next.rpc === "unauthenticated") {
      if (previous.rpc === "unauthenticated" && !running && !online) return
      endRound()
      online = false
      manifestStale = true
      publish("offline")
      options.onUnauthenticated?.()
      return
    }

    // Lost grants can make the event stream unavailable indefinitely. Read
    // the manifest over RPC before deciding whether replay is still required.
    const needsGrantCheck = () => options.isGrantScoped !== undefined && manifestStale
    if (running && requiresEvents && next.events !== "ready" && !needsGrantCheck()) {
      endRound()
      manifestStale = true
      publish("connecting")
    }
    if (running) {
      if (next.rpc !== "ready") running.interrupted = true
      // Only between attempts: this round's own calls move the plane too, and
      // waking on them would retry with no wait at all.
      if (cameBack && running.waiting) running.sleep.wake()
      return
    }

    if (options.isGrantScoped?.() && !halted) {
      followRpc()
      if (manifestStale && next.rpc === "ready" && previous.rpc !== "ready") {
        online = false
        begin()
      }
      return
    }

    const lostRpc = previous.rpc === "ready" && next.rpc !== "ready"
    const lostStream = previous.events === "ready" && next.events !== "ready"
    if (lostRpc || lostStream) manifestStale = true
    if (online) {
      if (!lostRpc && !lostStream) return
      online = false
      publish("connecting")
    } else if (halted && !cameBack) {
      return
    }
    if (requiresEvents && next.events !== "ready" && !(needsGrantCheck() && next.rpc === "ready"))
      return
    publish("connecting")
    begin()
  }

  const detach = planes.onPlaneHealthChange(apply)
  // A transport may or may not call a new listener with the current value.
  if (!running && !online && !halted) {
    if (health.rpc === "unauthenticated") {
      publish("offline")
      options.onUnauthenticated?.()
    } else if (options.isGrantScoped?.()) followRpc()
    else if (requiresEvents && health.events !== "ready") publish("connecting")
    else begin()
  }

  return {
    stop() {
      if (stopped) return
      stopped = true
      detach()
      endRound()
    },
  }
}

/**
 * Call `handler` whenever the Host is known to answer again: now if it does,
 * and after every return of either plane.
 *
 * The socket's own `connected` says nothing on a phone whose Host is reached
 * over the relay or a peer connection, where it never opens.
 */
export function onHostReachable(
  planes: PlaneHealthSource,
  handler: (plane: "rpc" | "events") => void
): () => void {
  let previous = planes.getPlaneHealth()
  let streamResumed = false
  if (previous.rpc === "ready") handler("rpc")
  return planes.onPlaneHealthChange((next) => {
    streamResumed = next.events === "ready" && (streamResumed || previous.events !== "ready")
    const answersAgain = next.rpc === "ready" && (previous.rpc !== "ready" || streamResumed)
    previous = next
    if (!answersAgain) return
    const plane = streamResumed ? "events" : "rpc"
    streamResumed = false
    handler(plane)
  })
}
