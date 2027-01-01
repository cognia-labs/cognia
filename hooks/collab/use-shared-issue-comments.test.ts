/** @jest-environment jsdom */

import { act, renderHook, waitFor } from "@testing-library/react"

import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import { publishCollabIssueCommentSignal } from "@/lib/collab/feed"
import { requestCollabRefresh, setCollabFeedLive } from "@/lib/collab/refresh-scheduler"
import { useSharedIssueComments } from "./use-shared-issue-comments"

const mockListEvents = jest.fn()
jest.mock("@/lib/collab/runtime-client", () => ({
  resolveCurrentCollabContext: async () => ({
    orgId: "org-1",
    client: { listEvents: (...args: unknown[]) => mockListEvents(...args) },
  }),
}))

const comment = (id: string, ts: number) => ({
  id,
  kind: "commented",
  ts,
  actor: { kind: "human", id: "usr_1" },
  payload: { body: id },
})

const issuesPulled = () =>
  act(async () => {
    await requestCollabRefresh(getActiveAccountId(), async () => ({
      status: "refreshed",
      orgId: "org-1",
      userId: "usr_1",
      issues: 1,
      workspaces: 1,
      members: 0,
      orgMember: true,
      plans: 0,
      runs: 0,
      legs: ["issues"],
    }))
  })

async function open() {
  const view = renderHook(({ id }) => useSharedIssueComments(id, "org-1"), {
    initialProps: { id: "iss-1" },
  })
  await waitFor(() => expect(mockListEvents).toHaveBeenCalledTimes(1))
  return view
}

beforeEach(() => {
  jest.useFakeTimers()
  mockListEvents.mockReset().mockResolvedValue([comment("old", 1), comment("new", 2)])
})
afterEach(() => {
  setCollabFeedLive(getActiveAccountId(), false)
  jest.useRealTimers()
})

it("reads the comments newest first and drops them with the issue", async () => {
  const view = await open()
  await waitFor(() => expect(view.result.current.comments.map((e) => e.id)).toEqual(["new", "old"]))
  mockListEvents.mockReturnValue(new Promise(() => {}))
  view.rerender({ id: "iss-2" })
  expect(view.result.current.comments).toEqual([])
})

it("while the feed is live, only this issue's comments or a gap read them again", async () => {
  setCollabFeedLive(getActiveAccountId(), true)
  await open()
  for (let i = 0; i < 5; i++) await issuesPulled()
  const signal = (value: Parameters<typeof publishCollabIssueCommentSignal>[1]) =>
    act(async () => publishCollabIssueCommentSignal(getActiveAccountId(), value))
  await signal({ reason: "changed", issueId: "iss-2" })
  expect(mockListEvents).toHaveBeenCalledTimes(1)
  await signal({ reason: "changed", issueId: "iss-1" })
  expect(mockListEvents).toHaveBeenCalledTimes(2)
  await signal({ reason: "gap" })
  expect(mockListEvents).toHaveBeenCalledTimes(3)
})

it("without the feed, a pull of the issues is the news", async () => {
  await open()
  await issuesPulled()
  expect(mockListEvents).toHaveBeenCalledTimes(2)
})

it("reads again for every pull, also for two that end in the same millisecond", async () => {
  await open()
  jest.setSystemTime(1_800_000_000_000)
  await issuesPulled()
  await issuesPulled()
  expect(Date.now()).toBe(1_800_000_000_000)
  expect(mockListEvents).toHaveBeenCalledTimes(3)
})

it("keeps the last answer through a failure and asks again after the next pull", async () => {
  setCollabFeedLive(getActiveAccountId(), true)
  const view = await open()
  await waitFor(() => expect(view.result.current.comments).toHaveLength(2))
  mockListEvents.mockRejectedValueOnce(new Error("offline"))
  await act(async () => view.result.current.reload())
  expect(view.result.current.comments).toHaveLength(2)
  await issuesPulled()
  expect(mockListEvents).toHaveBeenCalledTimes(3)
})
