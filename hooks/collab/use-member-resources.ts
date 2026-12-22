"use client"

/** What members hold beyond their seats, read from the server for whoever may decide about it. */

import type {
  CollabDepartures,
  CollabExecutionCapacity,
  CollabMemberResources,
  CollabRunGrants,
} from "@/lib/collab/client"
import type { CurrentCollabContext } from "@/lib/collab/runtime-client"

import { useServerAnswer, type ServerAnswer } from "./use-server-answer"

type Context = CurrentCollabContext | null

/** What pausing or removing `userId` ends, and what is left from an earlier time. */
export function useMemberResources(
  context: Context,
  userId: string | null
): ServerAnswer<CollabMemberResources> {
  return useServerAnswer(
    userId ? context : null,
    JSON.stringify(["resources", userId]),
    ["membership"],
    (current, signal) => current.client.getMemberResources(current.orgId, userId!, { signal })
  )
}

export function useDepartures(context: Context): ServerAnswer<CollabDepartures> {
  return useServerAnswer(context, "departures", ["membership"], (current, signal) =>
    current.client.listDepartures(current.orgId, { signal })
  )
}

/** Nothing announces a run starting or ending, so callers offer a re-read. */
export function useExecutionCapacity(context: Context): ServerAnswer<CollabExecutionCapacity> {
  return useServerAnswer(context, "capacity", ["membership"], (current, signal) =>
    current.client.getExecutionCapacity(current.orgId, { signal })
  )
}

/** This person's own runs, and access to a run they gave or got. */
export function useRunGrants(context: Context): ServerAnswer<CollabRunGrants> {
  return useServerAnswer(context, "run-grants", ["run_grant", "membership"], (current, signal) =>
    current.client.listRunGrants(current.orgId, { signal })
  )
}
