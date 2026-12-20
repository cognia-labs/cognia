// The paired desktop's live pet snapshot (`pet_get`, ADR-0219 as amended by
// ADR-0273 §12), for the remote pet pane of a phone or browser shell.
//
// Nothing about the pet is mirrored to this device any more, so the snapshot is
// the whole picture: the figure, whether it is open on the desktop, and do not
// disturb. The hook keeps it fresh:
//
//   - on mount and when the host changes;
//   - every `PET_REMOTE_SNAPSHOT_POLL_MS` while the window is visible, with one
//     catch-up fetch when it becomes visible again (a phone coming back from
//     the lock screen);
//   - when the window regains focus;
//   - after a remote write (the pane calls `refresh`).
//
// A failed refresh keeps the last good snapshot and reports why, so the pane
// can say "couldn't reach your desktop" over the state it last saw rather than
// blanking the page.

"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { useDocumentHidden } from "@/hooks/use-document-hidden"
import { PetRemoteSnapshotError, type PetRemoteClient } from "@/lib/pet/remote/client"
import { livePetRemoteClient } from "@/lib/pet/remote/live-transport"
import type { PetRemoteSnapshot } from "@/lib/pet/remote/types"

export type PetRemoteSnapshotFailure =
  /** The call failed: the desktop did not answer. */
  | "unreachable"
  /** The desktop answered something that is not a pet snapshot. */
  | "invalid"

export interface PetRemoteSnapshotState {
  /** Undefined until the desktop first answers. */
  snapshot: PetRemoteSnapshot | undefined
  /** This device's clock when `snapshot` arrived; host times age from it. */
  fetchedAt: number | null
  /** Why the latest refresh failed, or null after a success. */
  error: PetRemoteSnapshotFailure | null
  /** Ask the desktop again. Resolves to the snapshot, or null on failure. */
  refresh: () => Promise<PetRemoteSnapshot | null>
}

export interface UsePetRemoteSnapshotDeps {
  getClient?: () => PetRemoteClient
  now?: () => number
  /** Active remote host identity; changing it drops stale snapshot state and re-fetches. */
  hostId?: string | null
  /** Poll period while visible. Defaults to `PET_REMOTE_SNAPSHOT_POLL_MS`. */
  pollMs?: number
}

/**
 * How often a visible pane asks again. Do not disturb and the figure's
 * visibility change on the scale of minutes, and a write refreshes at once.
 */
export const PET_REMOTE_SNAPSHOT_POLL_MS = 30_000

const systemNow = () => Date.now()

type LoadResult =
  | { ticket: number; snapshot: PetRemoteSnapshot }
  | { ticket: number; failure: PetRemoteSnapshotFailure }

interface SnapshotData {
  snapshot: PetRemoteSnapshot | undefined
  fetchedAt: number | null
  error: PetRemoteSnapshotFailure | null
}

const EMPTY: SnapshotData = { snapshot: undefined, fetchedAt: null, error: null }

export function usePetRemoteSnapshot(
  enabled: boolean,
  deps: UsePetRemoteSnapshotDeps = {}
): PetRemoteSnapshotState {
  const getClient = deps.getClient ?? livePetRemoteClient
  const now = deps.now ?? systemNow
  const hostId = deps.hostId
  const pollMs = deps.pollMs ?? PET_REMOTE_SNAPSHOT_POLL_MS
  const [data, setData] = useState<SnapshotData>(EMPTY)
  // Only the newest request may write: a slow answer to an older refresh must
  // not overwrite a newer one, and nothing from a previous host survives.
  const sequence = useRef(0)
  const mounted = useRef(true)
  const prevHostId = useRef<string | null | undefined>(hostId)

  useEffect(() => {
    if (prevHostId.current === hostId) return
    prevHostId.current = hostId
    sequence.current += 1
    setData(EMPTY)
  }, [hostId])

  // Fetching and applying are split so the effects below only ever set state
  // from a promise callback, never synchronously in their own body.
  const load = useCallback(async (): Promise<LoadResult> => {
    const ticket = ++sequence.current
    try {
      return { ticket, snapshot: await getClient().getSnapshot() }
    } catch (error) {
      return {
        ticket,
        failure: error instanceof PetRemoteSnapshotError ? "invalid" : "unreachable",
      }
    }
  }, [getClient])

  const apply = useCallback(
    (result: LoadResult): PetRemoteSnapshot | null => {
      if (mounted.current && result.ticket === sequence.current) {
        if ("snapshot" in result) {
          setData({ snapshot: result.snapshot, fetchedAt: now(), error: null })
        } else {
          setData((previous) => ({ ...previous, error: result.failure }))
        }
      }
      return "snapshot" in result ? result.snapshot : null
    },
    [now]
  )

  const refresh = useCallback(async (): Promise<PetRemoteSnapshot | null> => {
    if (!enabled) return null
    return apply(await load())
  }, [enabled, load, apply])

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  useEffect(() => {
    if (!enabled) return
    const run = () => {
      void load().then(apply)
    }
    run()
    window.addEventListener("focus", run)
    return () => window.removeEventListener("focus", run)
  }, [enabled, hostId, load, apply])

  // Poll only while the window is visible: a hidden pane has no one to show
  // the answer to, and a phone in a pocket should not keep the desktop busy.
  const hidden = useDocumentHidden()
  useEffect(() => {
    if (!enabled || hidden) return
    const timer = setInterval(() => {
      void load().then(apply)
    }, pollMs)
    return () => clearInterval(timer)
  }, [enabled, hidden, pollMs, load, apply])

  // One catch-up fetch when the window becomes visible again (a phone back
  // from the lock screen), so the pane does not show a stale do not disturb
  // until the next tick.
  const wasHidden = useRef(hidden)
  useEffect(() => {
    const cameBack = wasHidden.current && !hidden
    wasHidden.current = hidden
    if (enabled && cameBack) void load().then(apply)
  }, [enabled, hidden, load, apply])

  return { ...data, refresh }
}

/**
 * When the host's do not disturb ends on THIS device's clock, or null when it
 * is off. Aged from the host's own timestamps: comparing the host's `dndUntil`
 * with this device's clock directly would be off by however far the two
 * clocks disagree. A stretch that has already run out reads as an end in the
 * past, which `usePetDnd` treats as off.
 */
export function petRemoteDndEnd(
  snapshot: PetRemoteSnapshot | undefined,
  fetchedAt: number | null
): number | null {
  if (!snapshot || snapshot.dndUntil === null || fetchedAt === null) return null
  return fetchedAt + Math.max(0, snapshot.dndUntil - snapshot.hostTime)
}
