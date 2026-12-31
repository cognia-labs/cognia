import { render, screen, within } from "@testing-library/react"
import type { ExecutionRunDetailState } from "@/hooks/agent-runs/use-execution-run-detail"
import type { ExecutionRun } from "@cognia/plugin-contract/types/execution/run"
import { RunEvidence, runHref } from "./run-evidence"

const run = (status: ExecutionRun["status"]) => ({ id: "execution:a1", status }) as ExecutionRun
const state = (
  detail: Partial<ExecutionRunDetailState["detail"]> = {},
  over: Partial<ExecutionRunDetailState> = {}
): ExecutionRunDetailState => ({
  run: run("completed"),
  detail: {
    activities: [],
    omittedActivityCount: 0,
    artifacts: [],
    verifications: [],
    changes: [],
    ...detail,
  },
  interrupts: [],
  journalAvailable: true,
  isLoading: false,
  ...over,
})
const test = (conclusion: "passed" | "failed") => ({
  id: `verification:${conclusion}`,
  title: "Tests",
  kind: "verification" as const,
  verification: { conclusion, runner: "jest" as const, passed: 3, failed: 1, skipped: 0 },
})

it("folds steps, changes and checks, and opens the run itself", () => {
  render(
    <RunEvidence
      runId="execution:a1"
      ranOn="This computer · Shop"
      state={state({
        activities: [
          { id: "t1", kind: "tool", category: "read", label: "Reading files", status: "completed" },
        ] as never,
        omittedActivityCount: 4,
        changes: [{ path: "src/login.ts", changeKind: "modified", sensitive: false }],
        verifications: [test("passed")] as never,
      })}
    />
  )
  expect(screen.getByTestId("run-evidence-open")).toHaveAttribute(
    "href",
    "/agent-runs?run=execution%3Aa1"
  )
  expect(screen.getByTestId("run-evidence-place")).toHaveTextContent("This computer · Shop")
  expect(screen.getByText("src/login.ts")).toBeInTheDocument()
  expect(within(screen.getByTestId("run-evidence-activity")).getByText("5")).toBeInTheDocument()
  expect(screen.getByTestId("run-evidence-tests")).not.toHaveAttribute("open")
})

it("opens the checks when one did not pass", () => {
  render(<RunEvidence runId="r" state={state({ verifications: [test("failed")] as never })} />)
  expect(screen.getByTestId("run-evidence-tests")).toHaveAttribute("open")
})

it("tells no change apart from changes nobody watched or could name", () => {
  const summary = (counts: Record<string, number>) => ({ counts, eventCount: 0, overflowCount: 0 })
  const view = render(<RunEvidence runId="r" state={state()} />)
  const changes = () => screen.getByTestId("run-evidence-changes")
  const untracked = changes().textContent
  view.rerender(<RunEvidence runId="r" state={state({ changeSummary: summary({}) })} />)
  expect(changes().textContent).not.toBe(untracked)
  view.rerender(
    <RunEvidence runId="r" state={state({ changeSummary: summary({ modified: 2 }) })} />
  )
  expect(within(changes()).getByText("2")).toBeInTheDocument()
})

it("claims nothing for a run that was never written or whose journal is elsewhere", () => {
  const view = render(<RunEvidence runId="r" state={state({}, { run: undefined })} />)
  expect(view.container).toBeEmptyDOMElement()
  view.rerender(<RunEvidence runId="r" state={state({}, { journalAvailable: false })} />)
  expect(screen.queryByTestId("run-evidence-changes")).not.toBeInTheDocument()
  expect(screen.getByTestId("run-evidence-open")).toBeInTheDocument()
  view.rerender(<RunEvidence runId="r" state={state({}, { run: undefined, isLoading: true })} />)
  expect(screen.queryByTestId("run-evidence")).not.toBeInTheDocument()
})

it("links a run by its encoded id", () => {
  expect(runHref("execution:a b")).toBe("/agent-runs?run=execution%3Aa%20b")
})
