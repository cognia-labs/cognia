/**
 * What the phone's Fleet page lists (ADR-0225 §9).
 *
 * Two sources describe the same computer: the agents it monitors, which the
 * page shows in full and can answer, and Glance's summary of every task, whose
 * counts the person just tapped. This joins them. A task both know is listed
 * once, as the monitored agent; the rest are listed as belonging to another
 * page. The summary carries a limited number of rows, so what it counted but
 * did not send is reported as a number.
 *
 * Pure: no React, no store.
 */

import type { FleetSession } from "@/lib/fleet/types"
import { fleetSessionOwner, taskIdentity } from "@/lib/island/owner"
import { sessionStatus } from "@/lib/island/projection"

import { GLANCE_STATE_OF } from "./build-fleet"
import type { GlanceFleetFilter } from "./requests"
import type { GlanceFleetRow, GlanceFleetSlice, GlanceFleetState } from "./snapshot"

export const FLEET_PAGE_FILTERS: readonly GlanceFleetFilter[] = ["awaiting", "working", "failed"]

export function isFleetPageFilter(value: string | null): value is GlanceFleetFilter {
  return value !== null && (FLEET_PAGE_FILTERS as readonly string[]).includes(value)
}

export interface FleetPageView {
  /** The monitored agents to list, in the order they were given. */
  sessions: FleetSession[]
  /** The tasks other pages handle, in the summary's order. */
  elsewhere: GlanceFleetRow[]
  /** Tasks the summary counted under this filter without sending them. */
  unlisted: number
  /** How many tasks each filter holds, listed or not. */
  counts: Record<GlanceFleetFilter, number>
  /** Whether the row a link named is among what this view lists. */
  hasLinkedRow: boolean
}

/**
 * The ids a monitored session can carry in the summary. A run of our own is
 * filed under its conversation when the computer knows it is one, which this
 * device cannot tell, so both are accepted.
 */
export function fleetSessionRowIds(session: FleetSession): string[] {
  const ids = [
    taskIdentity(fleetSessionOwner(session)),
    taskIdentity(fleetSessionOwner(session, () => true)),
  ]
  return ids.filter((id, index): id is string => id !== null && ids.indexOf(id) === index)
}

export function fleetPageView({
  sessions,
  slice,
  filter,
  rowId,
}: {
  sessions: readonly FleetSession[]
  slice: GlanceFleetSlice | null
  filter?: GlanceFleetFilter
  rowId?: string
}): FleetPageView {
  const rows = slice?.rows ?? []
  const monitored = sessions.map((session) => ({
    session,
    state: GLANCE_STATE_OF[sessionStatus(session)],
    ids: fleetSessionRowIds(session),
  }))
  const monitoredIds = new Set(monitored.flatMap((entry) => entry.ids))
  const sentIds = new Set(rows.map((row) => row.id))
  const elsewhere = rows.filter((row) => !monitoredIds.has(row.id))

  // Counted but not sent, less the ones this page lists from its own snapshot.
  const unlistedIn = (matches: (state: GlanceFleetState) => boolean, counted: number): number => {
    const sent = rows.filter((row) => matches(row.state)).length
    const known = monitored.filter(
      (entry) => matches(entry.state) && !entry.ids.some((id) => sentIds.has(id))
    ).length
    return Math.max(0, counted - sent - known)
  }
  const unlistedOf = (state: GlanceFleetFilter) =>
    unlistedIn((s) => s === state, slice?.counts[state] ?? 0)
  const countOf = (state: GlanceFleetFilter) =>
    monitored.filter((entry) => entry.state === state).length +
    elsewhere.filter((row) => row.state === state).length +
    unlistedOf(state)

  const shownSessions = monitored.filter((entry) => !filter || entry.state === filter)
  const shownElsewhere = elsewhere.filter((row) => !filter || row.state === filter)
  return {
    sessions: shownSessions.map((entry) => entry.session),
    elsewhere: shownElsewhere,
    unlisted: filter ? unlistedOf(filter) : unlistedIn(() => true, slice?.total ?? 0),
    counts: {
      awaiting: countOf("awaiting"),
      working: countOf("working"),
      failed: countOf("failed"),
    },
    hasLinkedRow:
      rowId !== undefined &&
      (shownSessions.some((entry) => entry.ids.includes(rowId)) ||
        shownElsewhere.some((row) => row.id === rowId)),
  }
}
