import { issueRunDispatchOutcome } from "./dispatch-outcome"

it("tells a started run from one stopped while its engine accepted it", () => {
  expect(issueRunDispatchOutcome({ status: "running" })).toBe("started")
  expect(issueRunDispatchOutcome({ status: "succeeded" })).toBe("started")
  expect(issueRunDispatchOutcome({ status: "cancelled" })).toBe("cancelled")
  expect(
    issueRunDispatchOutcome({
      status: "running",
      stopUnconfirmed: { at: 1, reason: "x", stopRequested: { reason: "x" } },
    })
  ).toBe("stopping")
  // A stop that failed on its own, nobody asked the dispatch to end.
  expect(
    issueRunDispatchOutcome({ status: "running", stopUnconfirmed: { at: 1, reason: "x" } })
  ).toBe("started")
})
