import { SeedHistoryIncompleteError } from "@/lib/workflow/runtime/seed-history"
import { StepInLoopError } from "@/lib/workflow/runtime/step-scope"
import { startRefusalOf } from "./start-refusal"

it("names the steps whose results are gone", () => {
  expect(startRefusalOf(new SeedHistoryIncompleteError("run", ["Fetch", "Parse"]))).toEqual({
    key: "historyGone",
    params: { steps: "Fetch, Parse" },
  })
})

it("recognises a step inside a loop, and nothing else", () => {
  expect(startRefusalOf(new StepInLoopError("body", "loop"))).toEqual({ key: "stepInLoop" })
  expect(startRefusalOf(new Error("offline"))).toBeNull()
})
