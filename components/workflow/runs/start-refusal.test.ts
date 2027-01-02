import { RunLeftWorkOpenError } from "@/lib/workflow/runtime/run-stop"
import { SeedHistoryIncompleteError } from "@/lib/workflow/runtime/seed-history"
import { StepInLoopError } from "@/lib/workflow/runtime/step-scope"
import { startRefusalOf } from "./start-refusal"

const RUN_ALL = { key: "runAll", request: { mode: "original-version", startStepId: undefined } }

it("names the steps whose results are gone", () => {
  expect(startRefusalOf(new SeedHistoryIncompleteError("run", ["Fetch", "Parse"]))).toEqual({
    key: "historyGone",
    params: { steps: "Fetch, Parse" },
    instead: RUN_ALL,
  })
})

it("recognises a step inside a loop, and nothing else", () => {
  expect(startRefusalOf(new StepInLoopError("body", "loop"))).toEqual({
    key: "stepInLoop",
    instead: RUN_ALL,
  })
  expect(startRefusalOf(new Error("offline"))).toBeNull()
})

it("asks for a look at what a step did before it is done again", () => {
  expect(startRefusalOf(new RunLeftWorkOpenError("run", "Charge"))).toEqual({
    key: "workOpen",
    params: { step: "Charge" },
    instead: { key: "runAgainAnyway", request: { afterCheck: true } },
  })
})
