/** @jest-environment jsdom */
import { act, renderHook, waitFor } from "@testing-library/react"

import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import { publishCollabAccessSignal } from "@/lib/collab/feed"
import type { CurrentCollabContext } from "@/lib/collab/runtime-client"
import { useServerAnswer } from "./use-server-answer"

const context = {
  localAccountId: "a",
  orgId: "org_a",
  userId: "usr_a",
  client: { baseUrl: "https://c.test" },
} as unknown as CurrentCollabContext

const signal = (body: Parameters<typeof publishCollabAccessSignal>[1]) =>
  act(async () => {
    publishCollabAccessSignal(getActiveAccountId(), body)
    await new Promise((resolve) => setTimeout(resolve, 350))
  })

it("asks once per question, and again only for what changes its answer or after a gap", async () => {
  const ask = jest.fn(async () => "yes")
  const { result, rerender } = renderHook(
    (props: { context: CurrentCollabContext | null; question: string }) =>
      useServerAnswer(props.context, props.question, ["membership"], ask),
    { initialProps: { context: null as CurrentCollabContext | null, question: "q1" } }
  )
  expect(ask).not.toHaveBeenCalled()
  rerender({ context, question: "q1" })
  await waitFor(() => expect(result.current.value).toBe("yes"))
  rerender({ context: { ...context }, question: "q1" })
  expect(ask).toHaveBeenCalledTimes(1)
  rerender({ context, question: "q2" })
  // The other question's answer is never shown for this one.
  expect(result.current.value).toBeNull()
  await waitFor(() => expect(result.current.value).toBe("yes"))
  await signal({ reason: "changed", entity: "invitation" })
  expect(ask).toHaveBeenCalledTimes(2)
  await signal({ reason: "changed", entity: "membership" })
  await signal({ reason: "gap" })
  expect(ask).toHaveBeenCalledTimes(4)
})

it("keeps what was read, and when, over a failed read until one succeeds", async () => {
  const ask = jest
    .fn()
    .mockResolvedValueOnce("old")
    .mockRejectedValueOnce(new Error("down"))
    .mockResolvedValueOnce("new")
  const now = jest.spyOn(Date, "now").mockReturnValue(5)
  try {
    const { result } = renderHook(() => useServerAnswer(context, "q", [], ask))
    await waitFor(() => expect(result.current.value).toBe("old"))
    now.mockReturnValue(9)
    act(() => result.current.reload())
    await waitFor(() => expect(result.current.error).toEqual(new Error("down")))
    expect(result.current).toMatchObject({ value: "old", readAt: 5 })
    act(() => result.current.reload())
    await waitFor(() => expect(result.current).toMatchObject({ value: "new", readAt: 9 }))
    expect(result.current.error).toBeNull()
  } finally {
    now.mockRestore()
  }
})
