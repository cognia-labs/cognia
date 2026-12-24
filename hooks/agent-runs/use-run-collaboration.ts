"use client"

/**
 * A Squad run's collaboration record, live, on this device or from its Host.
 *
 * The trajectory only grows, so both paths read behind a cursor and keep what
 * they have. Everything else in the source is small and replaced whole. An
 * answer that changes nothing does not re-render: a map that repaints every
 * three seconds is one nobody can read.
 */

import { useEffect, useState } from "react"
import { liveQuery } from "dexie"

import {
  readRunCollaboration,
  readRunMaterial,
  type RunCollaborationSource,
  type RunMaterialText,
} from "@/lib/execution/run-collaboration-source"
import { isCurrentPairing, readRunDetailFromHost, useRunHost } from "./use-run-host"

const LIVE_POLL_MS = 3_000
/** An ended run changes only when a party it asked answers. */
const ENDED_POLL_MS = 20_000
const ENDED = new Set(["completed", "failed", "cancelled", "terminated"])

export type RunCollaborationState =
  | { status: "loading" }
  /** Read from here or the Host, and neither holds the run's record. */
  | { status: "absent" }
  /** The Host did not answer. What was read before is kept. */
  | { status: "ready" | "stale"; source: RunCollaborationSource }
  | { status: "failed" }

/** Append what is new to what is known. The same object when nothing a view shows changed. */
export function mergeCollaboration(
  known: RunCollaborationSource | undefined,
  next: RunCollaborationSource
): RunCollaborationSource {
  if (!known) return next
  const fresh = next.events.filter((event) => event.sequence > known.cursor)
  const board = known.board ?? next.board
  const merged: RunCollaborationSource = {
    ...next,
    events: fresh.length > 0 ? [...known.events, ...fresh] : known.events,
    cursor: Math.max(known.cursor, next.cursor),
    ...(board ? { board } : {}),
  }
  const small = (source: RunCollaborationSource) =>
    JSON.stringify({ ...source, events: undefined, cursor: undefined })
  return fresh.length === 0 && small(merged) === small(known) ? known : merged
}

export function useRunCollaboration(runId: string | undefined): RunCollaborationState {
  const { remote, target, pairing } = useRunHost()
  const key = `${remote}:${pairing}:${runId ?? ""}`
  const [held, setHeld] = useState<{ key: string; state: RunCollaborationState }>()

  useEffect(() => {
    if (!runId) return
    let stopped = false
    let known: RunCollaborationSource | undefined
    // Ahead of `known.cursor` when the rows since then held nothing to show.
    let cursor = 0
    let complete = false
    const show = (state: RunCollaborationState) => {
      if (!stopped) setHeld({ key, state })
    }
    const receive = (next: RunCollaborationSource | undefined) => {
      if (!next) return show({ status: "absent" })
      const before = known
      known = mergeCollaboration(known, next)
      cursor = Math.max(cursor, next.cursor)
      complete = next.complete
      // A first page of a long record waits for the rest: half a run would be
      // drawn as if it were all of it.
      if (complete && known !== before) show({ status: "ready", source: known })
    }
    const fail = () => show(known ? { status: "stale", source: known } : { status: "failed" })

    if (!remote) {
      const subscription = liveQuery(() => readRunCollaboration(runId, cursor)).subscribe({
        next: async (page) => {
          receive(page)
          while (!stopped && page && !complete) receive(await readRunCollaboration(runId, cursor))
        },
        error: fail,
      })
      return () => {
        stopped = true
        subscription.unsubscribe()
      }
    }

    let timer: ReturnType<typeof setTimeout> | undefined
    let failed = false
    const poll = async () => {
      let again = false
      if (!document.hidden) {
        try {
          const answer = await readRunDetailFromHost(target, {
            runId,
            collaborationAfter: cursor,
          })
          if (!stopped && isCurrentPairing(pairing)) {
            if (failed && known) show({ status: "ready", source: known })
            failed = false
            receive(answer.collaboration)
            again = answer.collaboration !== undefined && !complete
          }
        } catch {
          failed = true
          if (isCurrentPairing(pairing)) fail()
        }
      }
      if (stopped) return
      const rest = known && ENDED.has(known.run.status) ? ENDED_POLL_MS : LIVE_POLL_MS
      timer = setTimeout(poll, again ? 0 : rest)
    }
    void poll()
    return () => {
      stopped = true
      if (timer) clearTimeout(timer)
    }
  }, [runId, remote, target, pairing, key])

  return held?.key === key ? held.state : { status: runId ? "loading" : "absent" }
}

export type RunMaterialState =
  | { status: "loading" }
  | ({ status: "ready" } & RunMaterialText)
  /** Not text, or no longer kept. */
  | { status: "absent" }
  | { status: "failed" }

/** The text of one material, read when it is opened. */
export function useRunMaterial(runId: string, materialId: string): RunMaterialState {
  const { remote, target } = useRunHost()
  const key = `${runId}:${materialId}`
  const [held, setHeld] = useState<{ key: string; state: RunMaterialState }>()

  useEffect(() => {
    let stopped = false
    const show = (state: RunMaterialState) => {
      if (!stopped) setHeld({ key, state })
    }
    const read = remote
      ? readRunDetailFromHost(target, { runId, materialId }).then((answer) => answer.material)
      : readRunMaterial(runId, materialId)
    read.then(
      (material) => show(material ? { status: "ready", ...material } : { status: "absent" }),
      () => show({ status: "failed" })
    )
    return () => {
      stopped = true
    }
  }, [key, runId, materialId, remote, target])

  return held?.key === key ? held.state : { status: "loading" }
}
