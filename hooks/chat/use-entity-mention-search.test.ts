/** @jest-environment jsdom */

import { act, renderHook, waitFor } from "@testing-library/react"

import {
  __resetEntityMentionSourcesForTests,
  registerEntityMentionSource,
  unregisterEntityMentionSource,
  type EntityMentionCandidate,
} from "@/lib/chat/mentions/entity-sources"
import type { EntitySelectionKind } from "@cognia/plugin-contract/types/artifact/artifact"
import { ENTITY_SEARCH_DEBOUNCE_MS, useEntityMentionSearch } from "./use-entity-mention-search"

// The index's progress signal, driven by hand.
const progressListeners = new Set<() => void>()
jest.mock("@/lib/chat/search/indexer", () => ({
  onSearchIndexProgress: (listener: () => void) => {
    progressListeners.add(listener)
    return () => progressListeners.delete(listener)
  },
}))

const trackEventMock = jest.fn()
jest.mock("@/lib/telemetry/events/track-event", () => ({
  trackEvent: (...args: unknown[]) => trackEventMock(...args),
}))

const CUSTOM = "custom" as EntitySelectionKind

function candidate(id: string): EntityMentionCandidate {
  return { entityKind: CUSTOM, id, title: id, searchText: id }
}

let search: jest.Mock

beforeEach(() => {
  trackEventMock.mockReset()
  jest.useFakeTimers()
  __resetEntityMentionSourcesForTests()
  search = jest.fn(async () => [candidate("a")])
  registerEntityMentionSource({
    entityKind: CUSTOM,
    prefix: "custom:",
    search: (q, ctx) => search(q, ctx),
    snapshot: async () => "body",
  })
})

afterEach(() => {
  jest.useRealTimers()
  unregisterEntityMentionSource(CUSTOM)
})

async function flushDebounce() {
  await act(async () => {
    jest.advanceTimersByTime(ENTITY_SEARCH_DEBOUNCE_MS)
  })
}

describe("useEntityMentionSearch", () => {
  it("is inert with no namespace — the panel is closed", () => {
    const { result } = renderHook(() =>
      useEntityMentionSearch({ namespace: null, query: "", context: {} })
    )
    expect(result.current.source).toBeNull()
    expect(result.current.loading).toBe(false)
    expect(search).not.toHaveBeenCalled()
  })

  it("resolves the source from the prefix and returns its rows", async () => {
    const { result } = renderHook(() =>
      useEntityMentionSearch({ namespace: "custom:", query: "a", context: {} })
    )
    await flushDebounce()
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.source?.entityKind).toBe(CUSTOM)
    expect(result.current.items).toEqual([candidate("a")])
  })

  it("debounces rather than scanning on every keystroke", async () => {
    const { rerender } = renderHook(
      ({ query }) => useEntityMentionSearch({ namespace: "custom:", query, context: {} }),
      { initialProps: { query: "a" } }
    )
    rerender({ query: "ab" })
    rerender({ query: "abc" })
    expect(search).not.toHaveBeenCalled()
    await flushDebounce()
    expect(search).toHaveBeenCalledTimes(1)
    expect(search).toHaveBeenCalledWith("abc", {
      projectId: null,
      sessionId: null,
      signal: expect.any(AbortSignal),
      refine: { pages: 1 },
    })
  })

  it("trims the query before handing it to the source", async () => {
    renderHook(() => useEntityMentionSearch({ namespace: "custom:", query: "  x ", context: {} }))
    await flushDebounce()
    expect(search).toHaveBeenCalledWith("x", expect.anything())
  })

  it("passes the workspace and conversation scope through", async () => {
    renderHook(() =>
      useEntityMentionSearch({
        namespace: "custom:",
        query: "",
        context: { projectId: "p1", sessionId: "s1" },
      })
    )
    await flushDebounce()
    expect(search).toHaveBeenCalledWith("", {
      projectId: "p1",
      sessionId: "s1",
      signal: expect.any(AbortSignal),
      refine: { pages: 1 },
    })
  })

  it("does not re-run when only the identity of the context object changes", async () => {
    // `context` is a fresh object every render; keying on it would re-scan on
    // every keystroke of the SURROUNDING message.
    const { rerender } = renderHook(
      ({ ctx }) => useEntityMentionSearch({ namespace: "custom:", query: "a", context: ctx }),
      { initialProps: { ctx: { projectId: "p1", sessionId: "s1" } } }
    )
    await flushDebounce()
    expect(search).toHaveBeenCalledTimes(1)
    rerender({ ctx: { projectId: "p1", sessionId: "s1" } })
    await flushDebounce()
    expect(search).toHaveBeenCalledTimes(1)
  })

  it("surfaces a failed read as an error, not as an empty list", async () => {
    // "No matches" when the table could not be opened is exactly the lie the
    // dormancy rule exists to prevent.
    search.mockRejectedValueOnce(new Error("db closed"))
    const { result } = renderHook(() =>
      useEntityMentionSearch({ namespace: "custom:", query: "a", context: {} })
    )
    await flushDebounce()
    await waitFor(() => expect(result.current.error).toBe("db closed"))
    expect(result.current.items).toEqual([])
    expect(result.current.loading).toBe(false)
  })

  it("clears a previous error once a later query succeeds", async () => {
    search.mockRejectedValueOnce(new Error("db closed"))
    const { result, rerender } = renderHook(
      ({ query }) => useEntityMentionSearch({ namespace: "custom:", query, context: {} }),
      { initialProps: { query: "a" } }
    )
    await flushDebounce()
    await waitFor(() => expect(result.current.error).toBe("db closed"))
    rerender({ query: "b" })
    await flushDebounce()
    await waitFor(() => expect(result.current.error).toBeNull())
  })

  it("says when a source answered from this device's copy, and forgets it on the next answer", async () => {
    search.mockResolvedValueOnce({ candidates: [candidate("a")], reach: "device-copy" })
    const { result, rerender } = renderHook(
      ({ query }) => useEntityMentionSearch({ namespace: "custom:", query, context: {} }),
      { initialProps: { query: "a" } }
    )
    expect(result.current.reach).toBeNull()
    await flushDebounce()
    await waitFor(() => expect(result.current.reach).toBe("device-copy"))
    expect(result.current.items).toEqual([candidate("a")])

    rerender({ query: "b" })
    await flushDebounce()
    await waitFor(() => expect(result.current.reach).toBeNull())
    expect(result.current.items).toEqual([candidate("a")])
  })

  // F05: the read behind a replaced query is stopped, not just ignored.
  it("aborts the search of a query that was replaced", async () => {
    let first: AbortSignal | undefined
    search.mockImplementationOnce(async (_q: string, ctx: { signal: AbortSignal }) => {
      first = ctx.signal
      return new Promise(() => {})
    })
    const { rerender } = renderHook(
      ({ query }) => useEntityMentionSearch({ namespace: "custom:", query, context: {} }),
      { initialProps: { query: "a" } }
    )
    await flushDebounce()
    expect(first?.aborted).toBe(false)
    rerender({ query: "ab" })
    expect(first?.aborted).toBe(true)
  })

  // A07: an answer drawn from a half-built index is asked again as the index
  // grows, for the query still typed — and says how much it covers meanwhile.
  it("asks again as the index grows while its answer said it was still indexing", async () => {
    search
      .mockResolvedValueOnce({ candidates: [], coverage: "indexing" })
      .mockResolvedValueOnce({ candidates: [candidate("kestrel")] })
    const { result } = renderHook(() =>
      useEntityMentionSearch({ namespace: "custom:", query: "kes", context: {} })
    )
    await flushDebounce()
    await waitFor(() => expect(result.current.coverage).toBe("indexing"))
    expect(result.current.settled).toBe(true)
    expect(progressListeners.size).toBe(1)
    act(() => {
      for (const listener of progressListeners) listener()
    })
    await flushDebounce()
    await waitFor(() => expect(result.current.items).toEqual([candidate("kestrel")]))
    expect(result.current.coverage).toBeNull()
    expect(search).toHaveBeenCalledTimes(2)
    // A complete answer stops listening.
    expect(progressListeners.size).toBe(0)
  })

  it("does not listen for index progress once the answer covers everything", async () => {
    search.mockResolvedValueOnce({ candidates: [], coverage: "partial" })
    const { result } = renderHook(() =>
      useEntityMentionSearch({ namespace: "custom:", query: "kes", context: {} })
    )
    await flushDebounce()
    await waitFor(() => expect(result.current.coverage).toBe("partial"))
    expect(progressListeners.size).toBe(0)
  })

  it("drops the device-copy notice when the next read fails outright", async () => {
    search.mockResolvedValueOnce({ candidates: [candidate("a")], reach: "device-copy" })
    const { result, rerender } = renderHook(
      ({ query }) => useEntityMentionSearch({ namespace: "custom:", query, context: {} }),
      { initialProps: { query: "a" } }
    )
    await flushDebounce()
    await waitFor(() => expect(result.current.reach).toBe("device-copy"))
    search.mockRejectedValueOnce(new Error("db closed"))
    rerender({ query: "b" })
    await flushDebounce()
    await waitFor(() => expect(result.current.error).toBe("db closed"))
    expect(result.current.reach).toBeNull()
  })

  // A02: the rows on screen belong to the query they answered. Until the query
  // as typed now has its own answer, the panel must not let Enter take one.
  it("is unsettled until the current query has its own answer", async () => {
    search.mockImplementation(async (q: string) => [candidate(q)])
    const { result, rerender } = renderHook(
      ({ query }) => useEntityMentionSearch({ namespace: "custom:", query, context: {} }),
      { initialProps: { query: "apple" } }
    )
    expect(result.current.settled).toBe(false)
    await flushDebounce()
    await waitFor(() => expect(result.current.settled).toBe(true))
    expect(result.current.items).toEqual([candidate("apple")])

    rerender({ query: "orange" })
    // The apple rows are still on screen, but they do not answer "orange".
    expect(result.current.items).toEqual([candidate("apple")])
    expect(result.current.settled).toBe(false)
    await flushDebounce()
    await waitFor(() => expect(result.current.settled).toBe(true))
    expect(result.current.items).toEqual([candidate("orange")])
  })

  it("is settled by a failed answer too, so the error can be acted on", async () => {
    search.mockRejectedValueOnce(new Error("Read failed"))
    const { result } = renderHook(() =>
      useEntityMentionSearch({ namespace: "custom:", query: "x", context: {} })
    )
    await flushDebounce()
    await waitFor(() => expect(result.current.settled).toBe(true))
    expect(result.current.error).toBe("Read failed")
  })

  it("is unsettled again when the conversation scope changes", async () => {
    const { result, rerender } = renderHook(
      ({ sessionId }) =>
        useEntityMentionSearch({ namespace: "custom:", query: "a", context: { sessionId } }),
      { initialProps: { sessionId: "s1" } }
    )
    await flushDebounce()
    await waitFor(() => expect(result.current.settled).toBe(true))
    rerender({ sessionId: "s2" })
    expect(result.current.settled).toBe(false)
  })

  it("reports no source for an unregistered prefix", () => {
    const { result } = renderHook(() =>
      useEntityMentionSearch({ namespace: "nope:", query: "a", context: {} })
    )
    expect(result.current.source).toBeNull()
    expect(search).not.toHaveBeenCalled()
  })
})

describe("stability of the returned state", () => {
  // `composer-popover.tsx` builds its candidate list in a `useMemo` whose
  // dependency array holds this object. A fresh identity per render rebuilt the
  // whole list every frame and reset the keyboard highlight mid-typing — the
  // sibling `use-remote-doc-search.ts` documents the same contract.
  it("keeps the same object across a render with no input change", async () => {
    const { result, rerender } = renderHook(() =>
      useEntityMentionSearch({ namespace: "custom:", query: "a", context: {} })
    )
    await flushDebounce()
    const first = result.current
    rerender()
    expect(result.current).toBe(first)
  })

  it("survives a re-render caused by a fresh context object", async () => {
    const { result, rerender } = renderHook(
      ({ context }: { context: { projectId?: string | null } }) =>
        useEntityMentionSearch({ namespace: "custom:", query: "a", context }),
      { initialProps: { context: { projectId: "p" } } }
    )
    await flushDebounce()
    const first = result.current
    // A new object with the same primitive fields — what the composer passes on
    // every keystroke of the SURROUNDING message.
    rerender({ context: { projectId: "p" } })
    expect(result.current).toBe(first)
  })

  it("produces a new object when the results actually change", async () => {
    const { result, rerender } = renderHook(
      ({ query }: { query: string }) =>
        useEntityMentionSearch({ namespace: "custom:", query, context: {} }),
      { initialProps: { query: "a" } }
    )
    await flushDebounce()
    const first = result.current
    search.mockResolvedValueOnce([candidate("b")])
    rerender({ query: "b" })
    await flushDebounce()
    await waitFor(() => expect(result.current.items).toHaveLength(1))
    expect(result.current).not.toBe(first)
  })

  // G04: what a search found, in counts and enums — never the query.
  describe("chat.reference.searched", () => {
    it("reports a settled typed query: rows, coverage, where it was answered", async () => {
      search.mockResolvedValue({
        candidates: [candidate("a"), candidate("b")],
        coverage: "partial",
      })
      const { result } = renderHook(() =>
        useEntityMentionSearch({ namespace: "custom:", query: "deploy", context: {} })
      )
      await flushDebounce()
      await waitFor(() => expect(result.current.loading).toBe(false))
      expect(trackEventMock).toHaveBeenCalledWith("chat.reference.searched", {
        entityKind: CUSTOM,
        resultCount: 2,
        coverage: "partial",
        reach: "local",
        query: "typed",
        durationMs: expect.any(Number),
      })
      expect(JSON.stringify(trackEventMock.mock.calls)).not.toContain("deploy")
    })

    it("says the recent list was asked, and a whole answer is complete", async () => {
      const { result } = renderHook(() =>
        useEntityMentionSearch({ namespace: "custom:", query: "", context: {} })
      )
      await flushDebounce()
      await waitFor(() => expect(result.current.loading).toBe(false))
      expect(trackEventMock).toHaveBeenCalledWith(
        "chat.reference.searched",
        expect.objectContaining({ query: "empty", coverage: "complete", resultCount: 1 })
      )
    })

    it("names an answer from this device's copy", async () => {
      search.mockResolvedValue({ candidates: [], reach: "device-copy" })
      const { result } = renderHook(() =>
        useEntityMentionSearch({ namespace: "custom:", query: "x", context: {} })
      )
      await flushDebounce()
      await waitFor(() => expect(result.current.loading).toBe(false))
      expect(trackEventMock).toHaveBeenCalledWith(
        "chat.reference.searched",
        expect.objectContaining({ reach: "device-copy", resultCount: 0 })
      )
    })

    it("reports a failed search", async () => {
      search.mockRejectedValue(new Error("db closed"))
      const { result } = renderHook(() =>
        useEntityMentionSearch({ namespace: "custom:", query: "x", context: {} })
      )
      await flushDebounce()
      await waitFor(() => expect(result.current.loading).toBe(false))
      expect(trackEventMock).toHaveBeenCalledWith(
        "chat.reference.searched",
        expect.objectContaining({ coverage: "failed", resultCount: 0 })
      )
    })

    it("reports nothing for a query replaced before it settled", async () => {
      const { rerender } = renderHook(
        ({ query }) => useEntityMentionSearch({ namespace: "custom:", query, context: {} }),
        { initialProps: { query: "a" } }
      )
      rerender({ query: "ab" })
      await flushDebounce()
      await waitFor(() => expect(trackEventMock).toHaveBeenCalledTimes(1))
    })
  })
})

// G01: what the panel narrowed the list to, and the pages it asked for.
describe("useEntityMentionSearch — a narrowed list", () => {
  const HISTORY = "history" as EntitySelectionKind
  let refinements: jest.Mock

  beforeEach(() => {
    refinements = jest.fn(async () => ["source", "period"] as const)
    registerEntityMentionSource({
      entityKind: HISTORY,
      prefix: "history:",
      search: async (q, ctx) => {
        await search(q, ctx)
        return { candidates: [candidate("h")], more: (ctx.refine?.pages ?? 1) < 2 }
      },
      refinements: () => refinements(),
      snapshot: async () => "body",
    })
  })

  afterEach(() => {
    unregisterEntityMentionSource(HISTORY)
  })

  it("hands the narrowing to the source and says whether there is another page", async () => {
    const { result, rerender } = renderHook(
      ({ pages }) =>
        useEntityMentionSearch({
          namespace: "history:",
          query: "",
          context: {},
          refine: { sourceSessionId: "s2", period: "month", pages },
        }),
      { initialProps: { pages: 1 } }
    )
    await flushDebounce()
    await waitFor(() => expect(result.current.settled).toBe(true))
    expect(search).toHaveBeenLastCalledWith("", {
      projectId: null,
      sessionId: null,
      signal: expect.any(AbortSignal),
      refine: { sourceSessionId: "s2", period: "month", pages: 1 },
    })
    expect(result.current.more).toBe(true)
    expect(result.current.refinements).toEqual(["source", "period"])

    // A further page is a new search, and its answer is what the list says.
    rerender({ pages: 2 })
    expect(result.current.settled).toBe(false)
    await flushDebounce()
    await waitFor(() => expect(result.current.settled).toBe(true))
    expect(search).toHaveBeenLastCalledWith(
      "",
      expect.objectContaining({ refine: expect.objectContaining({ pages: 2 }) })
    )
    expect(result.current.more).toBe(false)
  })

  it("re-runs when the narrowing changes, not when the panel re-renders", async () => {
    const { rerender } = renderHook(
      ({ speaker }: { speaker?: "user" | "assistant" }) =>
        useEntityMentionSearch({
          namespace: "history:",
          query: "",
          context: {},
          refine: { ...(speaker ? { speaker } : {}), pages: 1 },
        }),
      { initialProps: {} as { speaker?: "user" | "assistant" } }
    )
    await flushDebounce()
    rerender({})
    await flushDebounce()
    expect(search).toHaveBeenCalledTimes(1)
    rerender({ speaker: "assistant" })
    await flushDebounce()
    expect(search).toHaveBeenCalledTimes(2)
    expect(search).toHaveBeenLastCalledWith(
      "",
      expect.objectContaining({ refine: { speaker: "assistant", pages: 1 } })
    )
  })

  it("offers no controls for a source without refinements, or one that cannot say", async () => {
    const plain = renderHook(() =>
      useEntityMentionSearch({ namespace: "custom:", query: "", context: {} })
    )
    await flushDebounce()
    await waitFor(() => expect(plain.result.current.settled).toBe(true))
    expect(plain.result.current.refinements).toEqual([])
    expect(plain.result.current.more).toBe(false)

    refinements.mockRejectedValue(new Error("no host"))
    const failing = renderHook(() =>
      useEntityMentionSearch({ namespace: "history:", query: "", context: {} })
    )
    await flushDebounce()
    await waitFor(() => expect(failing.result.current.settled).toBe(true))
    expect(failing.result.current.refinements).toEqual([])
  })
})
