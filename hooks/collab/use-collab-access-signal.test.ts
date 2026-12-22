/** @jest-environment jsdom */
import { act, renderHook } from "@testing-library/react"

import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import { publishCollabAccessSignal } from "@/lib/collab/feed"
import { notifyCollabScopeChanged } from "@/lib/collab/scope-events"
import { ACCESS_SIGNAL_COALESCE_MS, useCollabAccessSignal } from "./use-collab-access-signal"

beforeEach(() => jest.useFakeTimers())
afterEach(() => jest.useRealTimers())

const changed = (userId: string) => ({ reason: "changed", entity: "membership", userId }) as const
const publish = (userId: string) => publishCollabAccessSignal(getActiveAccountId(), changed(userId))
const elapse = () => act(() => jest.advanceTimersByTime(ACCESS_SIGNAL_COALESCE_MS))

it("hands a burst over in one call and stops with the component", () => {
  const seen = jest.fn()
  const { unmount } = renderHook(() => useCollabAccessSignal(seen))
  publish("a")
  publish("b")
  expect(seen).not.toHaveBeenCalled()
  elapse()
  expect(seen.mock.calls).toEqual([[[changed("a"), changed("b")]]])
  publish("c")
  unmount()
  elapse()
  expect(seen).toHaveBeenCalledTimes(1)
})

it("drops what the previous organization still owed after a switch, and keeps listening", () => {
  const seen = jest.fn()
  renderHook(() => useCollabAccessSignal(seen))
  publish("old")
  act(() => notifyCollabScopeChanged())
  elapse()
  expect(seen).not.toHaveBeenCalled()
  publish("new")
  elapse()
  expect(seen).toHaveBeenCalledWith([changed("new")])
})

it("listens to nothing while disabled", () => {
  const seen = jest.fn()
  renderHook(() => useCollabAccessSignal(seen, false))
  publish("a")
  elapse()
  expect(seen).not.toHaveBeenCalled()
})
