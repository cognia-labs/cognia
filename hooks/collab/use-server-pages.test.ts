/** @jest-environment jsdom */
import { act, renderHook, waitFor } from "@testing-library/react"

import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import { publishCollabAccessSignal } from "@/lib/collab/feed"
import type { CurrentCollabContext } from "@/lib/collab/runtime-client"
import { useServerPages, type ServerPagesQuestion } from "./use-server-pages"

const context = {
  localAccountId: "a",
  orgId: "org_a",
  userId: "usr_a",
  client: { baseUrl: "https://c.test" },
} as unknown as CurrentCollabContext

interface Page {
  rows: string[]
  next?: string
}

/** A server of three pages whose answers wait until the test lets them go. */
function heldServer(pages: Record<string, Page>) {
  const asked: { cursor: string; signal: AbortSignal; answer: (page?: Page) => Promise<void> }[] =
    []
  const ask = jest.fn(
    (_context: CurrentCollabContext, page: { cursor: string | undefined; signal: AbortSignal }) =>
      new Promise<Page>((resolve) => {
        const cursor = page.cursor ?? ""
        asked.push({
          cursor,
          signal: page.signal,
          answer: (other) => act(async () => resolve(other ?? pages[cursor]!)),
        })
      })
  )
  return { ask, asked }
}

const PAGES: Record<string, Page> = {
  "": { rows: ["a"], next: "a" },
  a: { rows: ["b"], next: "b" },
  b: { rows: ["c"] },
}
const rowsOf = (pages: readonly Page[] | null) => pages?.flatMap((page) => page.rows) ?? null

const mount = (ask: ServerPagesQuestion<Page>["ask"], initial = { question: "q" }) =>
  renderHook(
    (props: { question: string }) =>
      useServerPages<Page>(context, {
        question: props.question,
        changedBy: ["membership"],
        ask,
        nextOf: (page) => page.next,
      }),
    { initialProps: initial }
  )

it("reads a page at a time and ends where the server does", async () => {
  const { ask, asked } = heldServer(PAGES)
  const { result } = mount(ask)
  expect(result.current).toMatchObject({ pages: null, hasMore: false })
  await asked[0]!.answer()
  expect(rowsOf(result.current.pages)).toEqual(["a"])
  act(() => result.current.loadMore())
  act(() => result.current.loadMore())
  expect(result.current.loadingMore).toBe(true)
  expect(ask).toHaveBeenCalledTimes(2)
  await asked[1]!.answer()
  act(() => result.current.loadMore())
  await asked[2]!.answer()
  expect(rowsOf(result.current.pages)).toEqual(["a", "b", "c"])
  expect(result.current).toMatchObject({ hasMore: false, loadingMore: false })
  act(() => result.current.loadMore())
  expect(ask).toHaveBeenCalledTimes(3)
})

it("lets a slow re-read bring the page asked for meanwhile instead of dropping it (A03)", async () => {
  const { ask, asked } = heldServer(PAGES)
  const { result } = mount(ask)
  await asked[0]!.answer()
  act(() => result.current.reload())
  // The re-read is still out when the next page is asked for.
  act(() => result.current.loadMore())
  expect(ask).toHaveBeenCalledTimes(2)
  expect(result.current.loadingMore).toBe(true)
  await asked[1]!.answer({ rows: ["a2"], next: "a" })
  expect(asked[2]!.cursor).toBe("a")
  await asked[2]!.answer()
  expect(rowsOf(result.current.pages)).toEqual(["a2", "b"])
  expect(result.current.loadingMore).toBe(false)
})

it("re-reads as deep as it was shown, and owes a page a change interrupted", async () => {
  const { ask, asked } = heldServer(PAGES)
  const { result } = mount(ask)
  await asked[0]!.answer()
  act(() => result.current.loadMore())
  await act(async () => {
    publishCollabAccessSignal(getActiveAccountId(), { reason: "changed", entity: "membership" })
    await new Promise((resolve) => setTimeout(resolve, 350))
  })
  expect(asked[1]!.signal.aborted).toBe(true)
  // The page that was on its way never lands on rows read before the change.
  await asked[1]!.answer({ rows: ["stale"] })
  expect(rowsOf(result.current.pages)).toEqual(["a"])
  await asked[2]!.answer()
  await asked[3]!.answer()
  expect(rowsOf(result.current.pages)).toEqual(["a", "b"])
})

it("keeps the rows over a failed re-read or a failed next page, and says which", async () => {
  const answers: (Page | Error)[] = [PAGES[""]!, new Error("down"), new Error("gone"), PAGES[""]!]
  const ask = jest.fn(async () => {
    const answer = answers.shift()!
    if (answer instanceof Error) throw answer
    return answer
  })
  const { result } = mount(ask)
  await waitFor(() => expect(rowsOf(result.current.pages)).toEqual(["a"]))
  act(() => result.current.loadMore())
  await waitFor(() => expect(result.current.moreError).toEqual(new Error("down")))
  expect(result.current).toMatchObject({ error: null, loadingMore: false, hasMore: true })
  act(() => result.current.reload())
  await waitFor(() => expect(result.current.error).toEqual(new Error("gone")))
  expect(rowsOf(result.current.pages)).toEqual(["a"])
  act(() => result.current.reload())
  await waitFor(() => expect(result.current.error).toBeNull())
  // The depth asked for is what is on screen, not the page that failed.
  expect(ask).toHaveBeenCalledTimes(4)
})

it("never shows one question's rows under another", async () => {
  const { ask, asked } = heldServer(PAGES)
  const { result, rerender } = mount(ask)
  await asked[0]!.answer()
  act(() => result.current.loadMore())
  rerender({ question: "other" })
  expect(result.current).toMatchObject({ pages: null, hasMore: false, loadingMore: false })
  expect(asked[1]!.signal.aborted).toBe(true)
  await asked[2]!.answer({ rows: ["x"], next: "a" })
  expect(rowsOf(result.current.pages)).toEqual(["x"])
  expect(ask).toHaveBeenCalledTimes(3)
})
