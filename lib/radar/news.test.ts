import { isAllClear, isNews, newSince, sourceRefKey } from "./news"
import type { RadarDataItem, RadarSourceCoverage } from "@cognia/plugin-contract/types/radar/index"

const NOW = 1_000
const item = (over: Partial<RadarDataItem>): RadarDataItem => ({
  id: "draft:1",
  text: "x",
  source: "obligation",
  kind: "draft",
  at: 10,
  ...over,
})
const memory = (at: number) => item({ id: `m${at}`, source: "memory", kind: undefined, at })
const found = (items: RadarDataItem[], unlisted: RadarDataItem[] = []) => ({ items, unlisted })
const reported = (items: RadarDataItem[]) => ({
  generatedAt: NOW,
  sources: items.map(({ id, source, at, rev }) => ({ id, source, at, rev })),
})

it("tells an item by how it stands, or by its time when it has no other state", () => {
  expect(sourceRefKey(item({ rev: "open" }))).toBe(sourceRefKey(item({ rev: "open", at: 99 })))
  expect(sourceRefKey(item({ rev: "open" }))).not.toBe(sourceRefKey(item({ rev: "failed" })))
  expect(sourceRefKey(item({}))).not.toBe(sourceRefKey(item({ at: 99 })))
})

it("is news when something to do is new or changed, not when it still waits", () => {
  const known = item({ rev: "open" })
  expect(isNews(newSince(reported([known]), found([{ ...known, at: 500 }])))).toBe(false)
  for (const next of [item({ rev: "failed" }), item({ id: "draft:2", rev: "open" })]) {
    expect(newSince(reported([known]), found([known, next])).commitments).toEqual([next])
    expect(isNews(newSince(reported([known]), found([known, next])))).toBe(true)
  }
})

it("is news when as much was saved as a report needs, and counts only what came since", () => {
  const saved = (n: number) =>
    found([memory(1), ...Array.from({ length: n }, (_, i) => memory(NOW + 1 + i))])
  expect(newSince(reported([]), saved(4))).toEqual({ commitments: [], mails: [], saved: 4 })
  expect(isNews(newSince(reported([]), saved(4)))).toBe(false)
  expect(isNews(newSince(reported([]), saved(5)))).toBe(true)
})

// C09: only what a report could make use of is a reason to write one.
it("does not take an old memory that now has room for something new", () => {
  expect(newSince(reported([]), found([memory(1), memory(2)])).saved).toBe(0)
})

// C10
it("knows what the last report left out, and sees what is left out now", () => {
  const left = item({ id: "draft:2", rev: "open" })
  const last = { ...reported([]), unlisted: [sourceRefKey(left)] }
  expect(newSince(last, found([left])).commitments).toEqual([])
  expect(newSince(last, found([], [left])).commitments).toEqual([])
  const next = { ...left, rev: "changed" }
  expect(newSince(last, found([], [next])).commitments).toEqual([next])
})

it("is all news without a report", () => {
  expect(newSince(undefined, found([item({}), memory(1)]))).toMatchObject({
    commitments: [{ id: "draft:1" }],
    saved: 1,
  })
})

// B10
it("takes new unread mail for something to read, not something to do", () => {
  const mail = (id: number) =>
    item({ id: `ext:gmail:email:${id}`, source: "external", kind: "external-email", rev: "unread" })
  const inbox = (n: number) => found(Array.from({ length: n }, (_, id) => mail(id))).items
  const news = (n: number) => newSince(reported([mail(0)]), found(inbox(n)))
  expect(news(5)).toMatchObject({ commitments: [], saved: 0 })
  expect(news(5).mails).toHaveLength(4)
  expect(isNews(news(5))).toBe(false)
  expect(isNews(news(6))).toBe(true)
  const left = { source: "gmail", status: "partial", reason: "truncated", omitted: 12 } as const
  expect(isAllClear(inbox(8), [{ ...left, onlyMail: true }])).toBe(true)
  expect(isAllClear(inbox(8), [left])).toBe(false)
})

it("is all clear only when every source answered and nothing is to be done", () => {
  const ok: RadarSourceCoverage = { source: "obligation", status: "ok" }
  const meeting = item({ id: "ext:lark:1", source: "external", kind: "external-calendar" })
  expect(isAllClear([memory(1), meeting], [ok])).toBe(true)
  expect(isAllClear([item({})], [ok])).toBe(false)
  expect(isAllClear([item({ source: "external", kind: "external-task" })], [ok])).toBe(false)
  expect(isAllClear([], [ok, { source: "gmail", status: "unavailable" }])).toBe(false)
})
