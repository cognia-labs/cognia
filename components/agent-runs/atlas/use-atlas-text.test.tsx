/** @jest-environment jsdom */
import { renderHook } from "@testing-library/react"

import { atlasFrame, buildAtlas, type AtlasHappening } from "@/lib/execution/atlas/model"
import { atlasApprovalFixture, atlasSourceFixture } from "./atlas-fixture"
import { countStates, useAtlasText } from "./use-atlas-text"

const atlas = buildAtlas({ source: atlasSourceFixture(), approvals: [atlasApprovalFixture] })
const frame = atlasFrame(atlas)
const text = () => renderHook(() => useAtlasText(atlas, frame)).result.current

it("names what it knows and admits what it does not", () => {
  const { member, task, stage, stageOf } = text()
  expect([member("qa"), member("user"), member("gone")]).toEqual([
    "Tester",
    "You",
    "Someone outside this run",
  ])
  expect([task("t1"), task("gone")]).toEqual([
    "Reproduce the blank page",
    "A task that is no longer recorded",
  ])
  expect(stage({ number: 2 })).toBe("Step 2")
  expect(stageOf("gone")).toBe("")
})

it("never reads an unknown amount as zero", () => {
  const { tokens } = text()
  expect(tokens({ tokens: 0, unmeasured: 1, open: 0 })).toBe("tokens not reported")
  expect(tokens({ tokens: 0, unmeasured: 0, open: 1 })).toBe("counted when it finishes")
  expect(tokens({ tokens: 2_100, unmeasured: 1, open: 0 })).toBe("at least 2.1K tokens")
  expect(tokens({ tokens: 0, unmeasured: 0, open: 0 })).toBe("0 tokens")
})

it("has a sentence for every kind of event", () => {
  const { happening } = text()
  const said = atlas.happenings.map(happening)
  expect(said).toContain("Renderer started “Fix the font loading”.")
  expect(said).toContain("Tester started “Reproduce the blank page” again, start 2.")
  expect(said).toContain("Front end handed “Fix the font loading” over to Renderer.")
  expect(said).toContain("Tester wrote to Front end.")
  for (const action of ["pause", "resume", "stop", "terminate", "steer", "something_new"])
    said.push(happening({ kind: "control", id: action, at: 0, action } as AtlasHappening))
  for (const sentence of said) expect(sentence).toMatch(/^[^{}]+\.$/)
})

it("counts the states that are there, most urgent first", () => {
  expect(countStates(frame)).toEqual([
    { state: "needs_person", count: 1 },
    { state: "blocked", count: 1 },
    { state: "done", count: 1 },
  ])
})
