import type { IssueExternalRef, IssueRun } from "@cognia/plugin-contract/types/issues/index"
import {
  acceptedResultWait,
  awaitsVerdict,
  deliveredIssueRun,
  holdsAcceptance,
  latestIssueRun,
  refusedContinuation,
} from "./result-verdict"

const pull = (n: number, prState?: string): IssueExternalRef => ({
  provider: "github-pr",
  externalId: `o/r#${n}`,
  ...(prState ? { meta: { prState } } : {}),
})

describe("awaitsVerdict", () => {
  it("is true only for a result nobody judged that is judged here", () => {
    expect(awaitsVerdict({ status: "succeeded" })).toBe(true)
    expect(awaitsVerdict({ status: "failed" })).toBe(false)
    expect(awaitsVerdict({ status: "running" })).toBe(false)
    expect(awaitsVerdict({ status: "succeeded", parentRunId: "root" })).toBe(false)
    expect(awaitsVerdict({ status: "succeeded", checkedIn: true })).toBe(false)
    expect(
      awaitsVerdict({
        status: "succeeded",
        verdict: { outcome: "ended", by: { kind: "human" }, at: 1, reason: "no" },
      })
    ).toBe(false)
  })
})

describe("latestIssueRun", () => {
  it("goes by start time, not by list order", () => {
    const run = (id: string, startedAt: number) => ({ id, startedAt }) as IssueRun
    expect(latestIssueRun([run("a", 1), run("c", 3), run("b", 2)])?.id).toBe("c")
    expect(latestIssueRun([])).toBeUndefined()
  })
})

describe("the result a verdict on the issue is about", () => {
  const run = (id: string, startedAt: number, over: Partial<IssueRun> = {}) =>
    ({ id, startedAt, status: "succeeded", ...over }) as IssueRun
  const accepted = { acceptedResult: { runId: "a", by: { kind: "human" as const }, at: 1 } }

  it.each([
    ["failed", run("b", 2, { status: "failed" })],
    ["cancelled", run("b", 2, { status: "cancelled" })],
    ["still running", run("b", 2, { status: "running" })],
    ["only checked in", run("b", 2, { checkedIn: true })],
  ])("stays the same when a later run %s", (_name, later) => {
    expect(deliveredIssueRun([later, run("a", 1)])?.id).toBe("a")
    expect(holdsAcceptance(accepted, [later, run("a", 1)])).toBe(true)
  })

  it("is the later one once that delivered, which ends an earlier acceptance", () => {
    expect(deliveredIssueRun([run("a", 1), run("b", 2)])?.id).toBe("b")
    expect(holdsAcceptance(accepted, [run("a", 1), run("b", 2)])).toBe(false)
    expect(holdsAcceptance({}, [run("a", 1)])).toBe(false)
    expect(deliveredIssueRun([])).toBeUndefined()
  })
})

describe("a start that was to go on from an earlier run", () => {
  const continues = { runId: "a", kind: "rework", by: { kind: "human" }, at: 2, reason: "x" }
  const run = (id: string, startedAt: number, over: object = {}) =>
    ({ id, startedAt, status: "failed", targetId: "", ...over }) as IssueRun

  it("is still to be done while its engine never took it", () => {
    expect(refusedContinuation([run("a", 1), run("b", 2, { continues })])?.id).toBe("b")
    // Taken, on its way, started for itself, or followed by another run.
    for (const runs of [
      [run("b", 2, { continues, targetId: "t" })],
      [run("b", 2, { continues, status: "queued" })],
      [run("b", 2)],
      [run("b", 2, { continues }), run("c", 3, { targetId: "t" })],
      [],
    ]) {
      expect(refusedContinuation(runs)).toBeUndefined()
    }
  })
})

describe("acceptedResultWait", () => {
  it.each([
    ["nothing linked", [], false, null],
    ["an open pull request", [pull(1, "open")], false, "merge"],
    ["one merged and one open", [pull(1, "merged"), pull(2, "open")], false, "merge"],
    ["a pull request nobody read", [pull(1)], false, "merge-unknown"],
    ["only closed pull requests", [pull(1, "closed")], false, "pull-request-closed"],
    ["a merged one beside a closed one", [pull(1, "merged"), pull(2, "closed")], false, null],
    ["an unfinished sub-issue", [pull(1, "merged")], true, "sub-issues"],
  ] as const)("with %s", (_name, externalRefs, open, expected) => {
    expect(acceptedResultWait({ externalRefs: [...externalRefs] }, open)).toBe(expected)
  })
})
