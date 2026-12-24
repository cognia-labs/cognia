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
const found = (items: RadarDataItem[]) => ({ items, activity: items.map((row) => row.at) })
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
  expect(newSince(reported([]), saved(4))).toEqual({ commitments: [], saved: 4 })
  expect(isNews(newSince(reported([]), saved(4)))).toBe(false)
  expect(isNews(newSince(reported([]), saved(5)))).toBe(true)
})

it("is all news without a report", () => {
  expect(newSince(undefined, found([item({}), memory(1)]))).toMatchObject({
    commitments: [{ id: "draft:1" }],
    saved: 2,
  })
})

it("is all clear only when every source answered and nothing is to be done", () => {
  const ok: RadarSourceCoverage = { source: "obligation", status: "ok" }
  const meeting = item({ id: "ext:lark:1", source: "external", kind: "external-calendar" })
  expect(isAllClear([memory(1), meeting], [ok])).toBe(true)
  expect(isAllClear([item({})], [ok])).toBe(false)
  expect(isAllClear([item({ source: "external", kind: "external-task" })], [ok])).toBe(false)
  expect(isAllClear([], [ok, { source: "gmail", status: "unavailable" }])).toBe(false)
})
