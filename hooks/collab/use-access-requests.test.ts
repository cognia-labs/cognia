/** @jest-environment jsdom */
import { act, renderHook, waitFor } from "@testing-library/react"

import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import { publishCollabAccessSignal } from "@/lib/collab/feed"
import type { CurrentCollabContext } from "@/lib/collab/runtime-client"
import { useAccessRequests } from "./use-access-requests"

const page = (requests: object[]) => ({ requests, total: requests.length, nextCursor: null })
const contextFor = (listAccessRequests: jest.Mock, orgId = "org_a") =>
  ({
    localAccountId: "a",
    orgId,
    userId: "usr_a",
    client: { baseUrl: "https://c.test", listAccessRequests },
  }) as unknown as CurrentCollabContext

it("asks for one's own, or for the pending ones to decide, and nothing without a context", async () => {
  const list = jest.fn(async () => page([{ id: "war_1" }]))
  const context = contextFor(list)
  const { result, rerender } = renderHook(
    (props: { context: CurrentCollabContext | null; mine: boolean }) =>
      useAccessRequests(props.context, { mine: props.mine, workspaceId: "w1" }),
    { initialProps: { context: null as CurrentCollabContext | null, mine: true } }
  )
  expect(list).not.toHaveBeenCalled()
  rerender({ context, mine: true })
  await waitFor(() => expect(result.current.requests).toEqual([{ id: "war_1" }]))
  expect(result.current.total).toBe(1)
  expect(list).toHaveBeenLastCalledWith("org_a", {
    mine: true,
    workspaceId: "w1",
    cursor: undefined,
    signal: expect.any(AbortSignal),
  })
  rerender({ context, mine: false })
  // The other question's answer is never shown for this one.
  expect(result.current.requests).toBeNull()
  await waitFor(() => expect(result.current.requests).not.toBeNull())
  expect(list).toHaveBeenLastCalledWith("org_a", {
    status: "pending",
    workspaceId: "w1",
    cursor: undefined,
    signal: expect.any(AbortSignal),
  })
})

it("reads again when a request changes, and keeps the rows over a failed read", async () => {
  const list = jest
    .fn()
    .mockResolvedValueOnce(page([{ id: "war_1" }]))
    .mockRejectedValue(new Error("x"))
  const context = contextFor(list)
  const { result } = renderHook(() =>
    useAccessRequests(context, { mine: false, workspaceId: null })
  )
  await waitFor(() => expect(result.current.requests).toHaveLength(1))
  const publish = (entity: "workspace" | "access_request") =>
    act(async () => {
      publishCollabAccessSignal(getActiveAccountId(), { reason: "changed", entity })
      await new Promise((resolve) => setTimeout(resolve, 350))
    })
  await publish("workspace")
  expect(list).toHaveBeenCalledTimes(1)
  await publish("access_request")
  await waitFor(() => expect(result.current.error).toEqual(new Error("x")))
  expect(list).toHaveBeenCalledTimes(2)
  expect(result.current.requests).toHaveLength(1)
})
