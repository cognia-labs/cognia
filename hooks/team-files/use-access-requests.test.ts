/** @jest-environment jsdom */
import { renderHook, waitFor } from "@testing-library/react"

import type { CurrentCollabContext } from "@/lib/collab/runtime-client"
import type { AccessRequestList } from "@/lib/team-files/access-requests"
import { FakeTeamFilesServer } from "@/lib/team-files/testing/fake-team-files-server"

import { useAccessRequests } from "./use-access-requests"

function requestsFor(userId: string) {
  const server = new FakeTeamFilesServer({
    userId,
    orgId: "org_release",
    workspaces: [
      { id: "release", name: "Release", role: "maintainer" },
      { id: "archive", name: "Archive", role: "member" },
    ],
  })
  for (const [id, workspaceId, requesterUserId, status] of [
    ["review", "release", "bob", "pending"],
    ["hidden", "archive", "bob", "pending"],
    ["decision", "release", "alice", "denied"],
  ] as const) {
    server.accessRequests.set(id, {
      id,
      workspaceId,
      requesterUserId,
      status,
      resourceKind: "entry",
      resourceId: "brief",
      resourcePath: "brief.txt",
      requestedPermission: "write",
      reason: "Read the release brief",
      createdAt: 1,
      updatedAt: 1,
    })
  }
  return server
}

it("clears the previous request list immediately when the tab or signed-in person changes", async () => {
  const alice = requestsFor("alice")
  const bob = requestsFor("bob")
  const reviewer = alice.collabContext()
  const requester = bob.collabContext()
  const initialProps: { context: CurrentCollabContext | null; list: AccessRequestList } = {
    context: null,
    list: "review",
  }
  const { result, rerender } = renderHook(({ context, list }) => useAccessRequests(context, list), {
    initialProps,
  })
  const empty = { value: undefined, total: 0, settled: false, unread: [] }
  expect(result.current).toMatchObject({ ...empty, pending: false })
  expect(alice.requests).toEqual([])

  rerender({ context: reviewer, list: "review" })
  await waitFor(() => expect(result.current.value).toMatchObject([{ id: "review" }]))
  expect(result.current.total).toBe(1)

  rerender({ context: reviewer, list: "mine" })
  expect(result.current).toMatchObject({ ...empty, pending: true })
  await waitFor(() =>
    expect(result.current.value).toMatchObject([{ id: "decision", status: "denied" }])
  )
  expect(result.current.total).toBe(1)

  rerender({ context: requester, list: "mine" })
  expect(result.current).toMatchObject({ ...empty, pending: true })
  await waitFor(() => expect(result.current.total).toBe(2))
  expect(result.current.value?.map((request) => request.id).sort()).toEqual(["hidden", "review"])

  rerender({ context: null, list: "review" })
  expect(result.current).toMatchObject({ ...empty, pending: false })
  const path = "GET /v1/orgs/org_release/team-files/access-requests"
  const reads = (server: FakeTeamFilesServer) =>
    server.requests.filter((call) => call.startsWith(path))
  expect(reads(alice)).toEqual([path + "?status=pending", path + "?mine=true"])
  expect(reads(bob)).toEqual([path + "?mine=true"])
})
