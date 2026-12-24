/** @jest-environment jsdom */
import { act, renderHook, waitFor } from "@testing-library/react"

import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import { publishCollabAccessSignal } from "@/lib/collab/feed"
import type { CurrentCollabContext } from "@/lib/collab/runtime-client"
import { useAccessReviews } from "./use-access-reviews"

it("asks about one workspace or the organization, and again when a seat or a review changes", async () => {
  const listAccessReviews = jest.fn(async () => ({
    periodDays: 180,
    items: [],
    total: 0,
    nextCursor: null,
    elsewhere: [],
  }))
  const context = {
    localAccountId: "a",
    orgId: "org_a",
    userId: "usr_a",
    client: { baseUrl: "https://c.test", listAccessReviews },
  } as unknown as CurrentCollabContext
  const { result, rerender } = renderHook((id: string | null) => useAccessReviews(context, id), {
    initialProps: "w1" as string | null,
  })
  await waitFor(() => expect(result.current.pages?.[0]?.periodDays).toBe(180))
  expect(listAccessReviews).toHaveBeenLastCalledWith("org_a", {
    workspaceId: "w1",
    signal: expect.any(AbortSignal),
  })
  rerender(null)
  await waitFor(() =>
    expect(listAccessReviews).toHaveBeenLastCalledWith("org_a", { signal: expect.any(AbortSignal) })
  )
  await waitFor(() => expect(result.current.pages).not.toBeNull())
  for (const entity of ["access_review", "membership"] as const) {
    listAccessReviews.mockClear()
    await act(async () => {
      publishCollabAccessSignal(getActiveAccountId(), { reason: "changed", entity })
      await new Promise((resolve) => setTimeout(resolve, 350))
    })
    expect(listAccessReviews).toHaveBeenCalledTimes(1)
  }
})
