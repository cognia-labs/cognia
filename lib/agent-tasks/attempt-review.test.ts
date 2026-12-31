import type { RunEvent } from "@cognia/plugin-contract/types/execution/run"
import { attemptRisks, reviewOf, type AttemptRecord } from "./attempt-review"

const event = (type: RunEvent["type"], payload: Record<string, unknown> = {}) => ({ type, payload })
const ran = (...events: AttemptRecord["events"]): AttemptRecord => ({ status: "completed", events })
const checked = (id: string, result: "passed" | "failed") =>
  event(result === "passed" ? "tool.completed" : "tool.failed", { check: { id, result } })

describe("what a run reported (ADR-0288 §5)", () => {
  it("finds nothing in work that only read", () => {
    expect(
      attemptRisks(
        ran(
          event("run.started"),
          event("tool.completed", { toolName: "Read", category: "read" }),
          event("tool.completed", { toolName: "Bash", category: "command" }),
          event("resource.summary", { counts: { modified: 0, source: 0 } })
        ),
        "completed"
      )
    ).toEqual([])
  })

  it("does not take a fact nobody reported for a risk", () => {
    expect(attemptRisks(ran())).toEqual([])
    expect(attemptRisks(ran(event("tool.failed", { toolName: "Bash" })))).toEqual([])
  })

  it.each([
    ["the workspace", event("resource.changed", { path: "src/a.ts", captureClass: "source" })],
    ["a file tool outside it", event("tool.completed", { changedFiles: true })],
  ])("sees changed files from %s", (_from, changed) => {
    expect(attemptRisks(ran(changed))).toEqual(["files-changed"])
  })

  it.each([
    ["a build left behind", { path: "dist/a.js", captureClass: "generated", origin: "agent" }],
    ["the person edited meanwhile", { path: "a.ts", captureClass: "source", origin: "user" }],
    ["that is a recovery marker and no file", { resourceId: "sdk-session" }],
  ])("leaves out a change %s", (_what, payload) => {
    expect(attemptRisks(ran(event("resource.changed", payload)))).toEqual([])
  })

  it("sees what was sent, but not a send that failed", () => {
    expect(attemptRisks(ran(event("tool.completed", { sentOutside: true })))).toEqual([
      "sent-outside",
    ])
    expect(attemptRisks(ran(event("tool.failed", { sentOutside: true })))).toEqual([])
  })

  it("has a person look at what was done on the desktop, also by a step that failed", () => {
    for (const type of ["tool.completed", "tool.failed"] as const) {
      expect(attemptRisks(ran(event(type, { usedDesktop: true })))).toEqual(["desktop-used"])
    }
  })

  it("counts a check as it went the last time it ran, each by itself", () => {
    expect(attemptRisks(ran(checked("test", "failed")))).toEqual(["check-failed"])
    expect(attemptRisks(ran(checked("test", "failed"), checked("test", "passed")))).toEqual([])
    expect(attemptRisks(ran(checked("test", "passed"), checked("test", "failed")))).toEqual([
      "check-failed",
    ])
    // Another check that passed says nothing about this one.
    expect(attemptRisks(ran(checked("lint", "failed"), checked("test", "passed")))).toEqual([
      "check-failed",
    ])
  })

  it("sees a run that did not end normally", () => {
    expect(attemptRisks({ status: "cancelled", events: [] })).toEqual(["unfinished"])
    expect(attemptRisks(ran(), "max_tokens")).toEqual(["unfinished"])
  })

  it("names every risk once, the one that matters most first", () => {
    const record: AttemptRecord = {
      status: "failed",
      events: [
        event("tool.completed", { changedFiles: true, sentOutside: true }),
        event("tool.completed", { changedFiles: true }),
        checked("test", "failed"),
      ],
    }
    expect(attemptRisks(record)).toEqual([
      "unfinished",
      "check-failed",
      "sent-outside",
      "files-changed",
    ])
  })
})

describe("whether a person is asked", () => {
  const onRisk = { approvalPolicy: "on-risk" as const }
  const risky = ran(event("tool.completed", { changedFiles: true }))

  it("asks about a risk, and says why it did not ask when there is none", () => {
    expect(reviewOf(onRisk, { record: risky })).toEqual({
      asked: true,
      reasons: ["files-changed"],
    })
    expect(reviewOf(onRisk, { record: ran(), finishReason: "completed" })).toEqual({
      asked: false,
      reasons: ["no-risk"],
    })
  })

  it("asks when nothing tells what the attempt did", () => {
    expect(reviewOf(onRisk, {})).toEqual({ asked: true, reasons: ["no-record"] })
  })

  it("always asks about an issue's result, and says which risks it has", () => {
    expect(reviewOf(onRisk, { record: ran(), forIssue: true })).toEqual({
      asked: true,
      reasons: ["issue"],
    })
    expect(reviewOf(onRisk, { record: risky, forIssue: true }).reasons).toEqual([
      "issue",
      "files-changed",
    ])
  })

  it("does what the task is set to, whatever the run reported", () => {
    expect(reviewOf({ approvalPolicy: "auto" }, { record: risky })).toEqual({
      asked: false,
      reasons: ["never"],
    })
    expect(reviewOf({ approvalPolicy: "manual" }, { record: ran() })).toEqual({
      asked: true,
      reasons: ["always"],
    })
  })

  it("leaves work under a delivery to the delivery", () => {
    expect(reviewOf({ approvalPolicy: "manual", parentRunId: "root" }, {})).toEqual({
      asked: false,
      reasons: ["delivery"],
    })
  })
})
