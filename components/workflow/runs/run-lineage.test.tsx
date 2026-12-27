/**
 * @jest-environment jsdom
 */
import { render, screen, waitFor } from "@testing-library/react"

import { getDb } from "@/lib/db/schema"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import type { WorkflowRunRow } from "@cognia/plugin-contract/types/workflow/visual"

import { RunLineage } from "./run-lineage"

beforeEach(setupDbTestFixture())

const run = (id: string, workflowId: string, extra: Partial<WorkflowRunRow> = {}) =>
  ({
    id,
    workflowId,
    status: "succeeded",
    triggerKind: "trigger.manual",
    triggerPayload: {},
    startedAt: 100,
    completedAt: 200,
    workflowSnapshot: { id: workflowId, name: `Name of ${workflowId}`, nodes: [], edges: [] },
    ...extra,
  }) as unknown as WorkflowRunRow

const hrefOf = (name: string) => screen.getByRole("link", { name }).getAttribute("href")

it("links each related run to the workflow that run belongs to", async () => {
  const shown = run("run_child", "wf_child", {
    lineage: { rootRunId: "run_parent", parentRunId: "run_parent", retryOfRunId: "run_first" },
    replayedByRunIds: ["run_r1", "run_r2"],
  } as Partial<WorkflowRunRow>)
  await getDb().workflowRuns.bulkPut([
    shown,
    run("run_parent", "wf_parent"),
    run("run_first", "wf_child"),
    run("run_r2", "wf_child"),
    run("run_grandchild", "wf_grandchild", {
      lineage: { rootRunId: "run_parent", parentRunId: "run_child" },
    } as Partial<WorkflowRunRow>),
  ])
  render(<RunLineage run={shown} onHost={false} />)
  await waitFor(() =>
    expect(hrefOf("Parent run")).toBe("/workflows/run?id=wf_parent&runId=run_parent")
  )
  expect(hrefOf("Original run")).toBe("/workflows/run?id=wf_child&runId=run_first")
  // Each retry can be reached, not only the latest; one of them was deleted.
  expect(hrefOf("Retry 2")).toBe("/workflows/run?id=wf_child&runId=run_r2")
  expect(screen.getByText(/Retry 1 \(no longer kept\)/)).toBeInTheDocument()
  await waitFor(() =>
    expect(hrefOf("Name of wf_grandchild")).toBe(
      "/workflows/run?id=wf_grandchild&runId=run_grandchild"
    )
  )
})

it("still links a run this device has no row for when the Host has it", async () => {
  render(
    <RunLineage
      run={run("run_child", "wf_child", {
        lineage: { rootRunId: "run_parent", parentRunId: "run_parent" },
      } as Partial<WorkflowRunRow>)}
      onHost
    />
  )
  await waitFor(() => expect(hrefOf("Parent run")).toContain("runId=run_parent"))
})

it("shows nothing for a run on its own", () => {
  const { container } = render(<RunLineage run={run("run_1", "wf")} onHost={false} />)
  expect(container).toBeEmptyDOMElement()
})
