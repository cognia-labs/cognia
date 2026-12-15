/** @jest-environment jsdom */
import { act, renderHook } from "@testing-library/react"

import type { SessionBodySearcher } from "../runtime/session-body-index"
import type { SessionBodyResults } from "../state/types"
import { BODY_SEARCH_DEBOUNCE_MS, useSessionBodySearch } from "./useSessionBodySearch"

type Props = { query: string; sessionIds: string[]; enabled: boolean }

const done = (query: string, total = 2): SessionBodyResults => ({
  query,
  matches: [],
  scanned: total,
  total,
  done: true,
})

function mount(search: SessionBodySearcher, initial: Props) {
  const onResults = jest.fn<void, [SessionBodyResults]>()
  const view = renderHook((props: Props) => useSessionBodySearch({ ...props, search, onResults }), {
    initialProps: initial,
  })
  return { ...view, onResults }
}

beforeEach(() => jest.useFakeTimers())
afterEach(() => jest.useRealTimers())

it("searches once typing pauses, for the latest query only", async () => {
  const search = jest.fn<ReturnType<SessionBodySearcher>, Parameters<SessionBodySearcher>>(
    async (query) => done(query)
  )
  const { rerender, onResults } = mount(search, {
    query: "ec",
    sessionIds: ["a", "b"],
    enabled: true,
  })
  // Each keystroke inside the pause starts it over.
  await act(async () => {
    jest.advanceTimersByTime(BODY_SEARCH_DEBOUNCE_MS - 1)
  })
  rerender({ query: "econ", sessionIds: ["a", "b"], enabled: true })
  await act(async () => {
    jest.advanceTimersByTime(BODY_SEARCH_DEBOUNCE_MS - 1)
  })
  rerender({ query: " ECONN ", sessionIds: ["a", "b"], enabled: true })
  expect(search).not.toHaveBeenCalled()

  await act(async () => {
    jest.advanceTimersByTime(BODY_SEARCH_DEBOUNCE_MS)
  })

  expect(search).toHaveBeenCalledTimes(1)
  expect(search.mock.calls[0]!.slice(0, 2)).toEqual(["econn", ["a", "b"]])
  expect(onResults).toHaveBeenLastCalledWith(done("econn"))
})

it("passes progress on, and drops what an abandoned search reports", async () => {
  let progress: ((results: SessionBodyResults) => void) | undefined
  const pending: Array<(results: SessionBodyResults) => void> = []
  const search: SessionBodySearcher = (query, _ids, options) =>
    new Promise((resolve) => {
      progress = options?.onProgress
      pending.push(resolve)
    })
  const { rerender, onResults } = mount(search, {
    query: "first",
    sessionIds: ["a"],
    enabled: true,
  })
  await act(async () => {
    jest.advanceTimersByTime(BODY_SEARCH_DEBOUNCE_MS)
  })
  const partial = { ...done("first", 1), scanned: 0, done: false }
  act(() => progress!(partial))
  expect(onResults).toHaveBeenLastCalledWith(partial)

  // A new query abandons the first search; its late results never land.
  rerender({ query: "second", sessionIds: ["a"], enabled: true })
  await act(async () => {
    pending[0]!(done("first", 1))
  })
  expect(onResults).not.toHaveBeenCalledWith(done("first", 1))

  await act(async () => {
    jest.advanceTimersByTime(BODY_SEARCH_DEBOUNCE_MS)
  })
  await act(async () => {
    pending[1]!(done("second", 1))
  })
  expect(onResults).toHaveBeenLastCalledWith(done("second", 1))
})

it("reports an empty result for a query too short to search, without searching", () => {
  const search = jest.fn<ReturnType<SessionBodySearcher>, Parameters<SessionBodySearcher>>()
  const { onResults } = mount(search, { query: " e ", sessionIds: ["a"], enabled: true })
  expect(onResults).toHaveBeenCalledWith({
    query: "e",
    matches: [],
    scanned: 0,
    total: 0,
    done: true,
  })
  jest.advanceTimersByTime(BODY_SEARCH_DEBOUNCE_MS)
  expect(search).not.toHaveBeenCalled()
})

it("does nothing while switched off", () => {
  const search = jest.fn<ReturnType<SessionBodySearcher>, Parameters<SessionBodySearcher>>()
  const { onResults } = mount(search, { query: "query", sessionIds: ["a"], enabled: false })
  jest.advanceTimersByTime(BODY_SEARCH_DEBOUNCE_MS)
  expect(search).not.toHaveBeenCalled()
  expect(onResults).not.toHaveBeenCalled()
})

it("searches again when the list changes, not when it is merely rebuilt", async () => {
  const search = jest.fn<ReturnType<SessionBodySearcher>, Parameters<SessionBodySearcher>>(
    async (query) => done(query)
  )
  const { rerender } = mount(search, { query: "query", sessionIds: ["a", "b"], enabled: true })
  await act(async () => {
    jest.advanceTimersByTime(BODY_SEARCH_DEBOUNCE_MS)
  })
  rerender({ query: "query", sessionIds: ["a", "b"], enabled: true })
  await act(async () => {
    jest.advanceTimersByTime(BODY_SEARCH_DEBOUNCE_MS)
  })
  expect(search).toHaveBeenCalledTimes(1)

  rerender({ query: "query", sessionIds: ["a", "b", "c"], enabled: true })
  await act(async () => {
    jest.advanceTimersByTime(BODY_SEARCH_DEBOUNCE_MS)
  })
  expect(search).toHaveBeenCalledTimes(2)
  expect(search.mock.calls[1]![1]).toEqual(["a", "b", "c"])
})

it("settles a search that fails with nothing found", async () => {
  const search: SessionBodySearcher = async () => {
    throw new Error("disk on fire")
  }
  const { onResults } = mount(search, { query: "query", sessionIds: ["a", "b"], enabled: true })
  await act(async () => {
    jest.advanceTimersByTime(BODY_SEARCH_DEBOUNCE_MS)
  })
  expect(onResults).toHaveBeenLastCalledWith({
    query: "query",
    matches: [],
    scanned: 0,
    total: 2,
    done: true,
  })
})
