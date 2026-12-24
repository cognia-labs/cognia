"use client"

/** What members hold beyond their seats, read from the server for whoever may decide about it. */

import type {
  CollabDepartures,
  CollabExecutionCapacity,
  CollabMemberResources,
  CollabRunGrants,
  CollabServiceCandidates,
} from "@/lib/collab/client"
import type { CurrentCollabContext } from "@/lib/collab/runtime-client"

import { useServerAnswer, type ServerAnswer } from "./use-server-answer"
import { useServerPages, type ServerPages } from "./use-server-pages"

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

export function useDepartures(context: Context): ServerPages<CollabDepartures> {
  return useServerPages<CollabDepartures>(context, {
    question: "departures",
    changedBy: ["membership"],
    nextOf: (page) => page.nextCursor,
    ask: (current, page) => current.client.listDepartures(current.orgId, page),
  })
}

/** Who may take `serviceId` over: a seat or an organization role changes it. */
export function useServiceCandidates(
  context: Context,
  serviceId: string
): ServerPages<CollabServiceCandidates> {
  return useServerPages<CollabServiceCandidates>(context, {
    question: JSON.stringify(["service-candidates", serviceId]),
    changedBy: ["membership"],
    nextOf: (page) => page.nextCursor,
    ask: (current, page) =>
      current.client.listTeamServiceCandidates(current.orgId, serviceId, page),
  })
}

/** Nothing announces a run starting or ending, so callers offer a re-read. */
export function useExecutionCapacity(context: Context): ServerPages<CollabExecutionCapacity> {
  return useServerPages<CollabExecutionCapacity>(context, {
    question: "capacity",
    changedBy: ["membership"],
    nextOf: (page) => page.nextCursor,
    ask: (current, page) => current.client.getExecutionCapacity(current.orgId, page),
  })
}

/** This person's own runs in a workspace, and access to a run there they gave or got. */
export function useRunGrants(context: Context, workspaceId: string): ServerAnswer<CollabRunGrants> {
  return useServerAnswer(
    context,
    JSON.stringify(["run-grants", workspaceId]),
    ["run_grant", "membership"],
    (current, signal) => current.client.listRunGrants(current.orgId, { workspaceId, signal })
  )
}
