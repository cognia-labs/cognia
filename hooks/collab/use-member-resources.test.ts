/** @jest-environment jsdom */
import { act, renderHook, waitFor } from "@testing-library/react"

import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import { publishCollabAccessSignal } from "@/lib/collab/feed"
import type { CurrentCollabContext } from "@/lib/collab/runtime-client"
import {
  useDepartures,
  useExecutionCapacity,
  useMemberResources,
  useRunGrants,
  useServiceCandidates,
} from "./use-member-resources"

const client = {
  baseUrl: "b",
  getMemberResources: jest.fn(async () => "resources"),
  listDepartures: jest.fn(async () => ({ name: "departures", nextCursor: null })),
  getExecutionCapacity: jest.fn(async () => ({ name: "capacity", nextCursor: null })),
  listRunGrants: jest.fn(async () => "grants"),
  listTeamServiceCandidates: jest.fn(async () => ({ people: ["usr_c"], nextCursor: null })),
}
const context = { orgId: "org_a", userId: "usr_a", client } as unknown as CurrentCollabContext

it("asks each question, and run grants again when one changes", async () => {
  const { result, rerender } = renderHook(
    (userId: string | null) => ({
      resources: useMemberResources(context, userId),
      departures: useDepartures(context),
      capacity: useExecutionCapacity(context),
      candidates: useServiceCandidates(context, "bot"),
      grants: useRunGrants(context, "w"),
    }),
    { initialProps: null as string | null }
  )
  await waitFor(() => expect(result.current.grants.value).toBe("grants"))
  expect(result.current.departures.pages).toMatchObject([{ name: "departures" }])
  expect(result.current.capacity.pages).toMatchObject([{ name: "capacity" }])
  expect(result.current.candidates.pages).toMatchObject([{ people: ["usr_c"] }])
  expect(client.listTeamServiceCandidates).toHaveBeenCalledWith("org_a", "bot", expect.anything())
  expect(client.listRunGrants).toHaveBeenCalledWith("org_a", {
    workspaceId: "w",
    signal: expect.any(AbortSignal),
  })
  // Nobody is about to be decided about.
  expect(client.getMemberResources).not.toHaveBeenCalled()
  rerender("usr_b")
  await waitFor(() => expect(result.current.resources.value).toBe("resources"))
  expect(client.getMemberResources).toHaveBeenCalledWith("org_a", "usr_b", {
    signal: expect.any(AbortSignal),
  })
  await act(async () => {
    publishCollabAccessSignal(getActiveAccountId(), { reason: "changed", entity: "run_grant" })
    await new Promise((resolve) => setTimeout(resolve, 350))
  })
  expect(client.listRunGrants).toHaveBeenCalledTimes(2)
  expect(client.listDepartures).toHaveBeenCalledTimes(1)
})
