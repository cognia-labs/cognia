import type { EvalRunCaseRow } from "@/lib/db/eval-run-cases"
import type { EvalRunRow } from "@/lib/db/eval-runs"
import { expect, test, type Page } from "@/tests/e2e/fixtures/test"

import { ensureAppMounted, readDexieRows } from "../helpers/db-reset"
import { seedWorkflow } from "../helpers/seed-workflow"
import { readRuns } from "../helpers/workflow-spec-helpers"

const DATASET_NAME = "E2E Tool Reliability"
const CAPABILITY = "chat.tool-use"
const CASE_INPUT = "Inspect the release and report its blocking checks."

interface PersistedEvalDataset {
  id: string
  name: string
  capability: string
  version: number
  gate?: {
    minPassAt1?: number
    maxTotalCostUsd?: number
  }
}

interface PersistedEvalCase {
  id: string
  datasetId: string
  input: string
  capability: string
  split?: string
  tags?: string[]
  notes?: string
  reference?: {
    expectedOutput?: string
    expectedTools?: string[]
    expectedContains?: string[]
  }
}

async function openLibrary(page: Page) {
  const classic = page.getByRole("heading", { name: "Agent Evaluation", exact: true })
  const lab = page.getByRole("heading", { name: "Model Evaluation Lab", exact: true })
  await expect(classic.or(lab)).toBeVisible()
  if (await lab.isVisible()) {
    await page.getByRole("button", { name: "Data", exact: true }).click()
    await page.getByRole("button", { name: "Open library", exact: true }).click()
  }
}

async function saveGate(page: Page, maxCost?: string) {
  const detail = page.getByTestId("dataset-detail")
  await detail.getByRole("button", { name: "More dataset actions" }).click()
  await page.getByRole("menuitem", { name: "Gate", exact: true }).click()
  const gateDialog = page.getByRole("dialog")
  await gateDialog.getByRole("spinbutton", { name: "Min pass@1" }).fill("0.8")
  if (maxCost) {
    await gateDialog.getByRole("spinbutton", { name: "Max total cost (USD)" }).fill(maxCost)
  }
  await gateDialog.getByRole("button", { name: "Save gate" }).click()
  await expect(gateDialog.getByRole("status")).toHaveText("Gate saved")
  await page.keyboard.press("Escape")
  await expect(detail.getByText("Gated", { exact: true })).toBeVisible()
}

test.describe("eval — durable dataset authoring", () => {
  test.use({ serviceWorkers: "block" })

  test.beforeEach(async ({ page, baseURL }) => {
    const appOrigin = new URL(baseURL!).origin
    await page.route(
      (url) => url.origin !== appOrigin,
      (route) => route.abort()
    )
    await ensureAppMounted(page, { entry: "/eval", onboarding: "completed" })

    await openLibrary(page)
    await page.getByRole("button", { name: "New dataset" }).click()

    const newDataset = page.getByTestId("new-dataset-form")
    await newDataset.getByRole("textbox", { name: "Dataset name" }).fill(DATASET_NAME)
    await newDataset
      .getByRole("textbox", { name: "Capability (e.g. chat.tool-use)" })
      .fill(CAPABILITY)
    await newDataset.getByRole("button", { name: "Create" }).click()

    const detail = page.getByTestId("dataset-detail")
    await expect(detail.getByRole("heading", { name: DATASET_NAME })).toBeVisible()
    await expect(detail).toContainText("v1")
  })

  test("creates a versioned dataset, case, and gate and restores them", async ({ page }) => {
    const detail = page.getByTestId("dataset-detail")
    const caseList = page.getByTestId("case-list")
    await caseList.getByRole("button", { name: "Add case" }).click()
    const editor = page.getByTestId("case-editor")
    await editor.getByRole("textbox", { name: "Input prompt" }).fill(CASE_INPUT)
    await editor.getByRole("textbox", { name: "Split" }).fill("regression")
    await editor.getByRole("textbox", { name: "Tags (comma-separated)" }).fill("release, tools")
    await editor.getByText("Reference (expected)", { exact: true }).click()
    await editor
      .getByRole("textbox", { name: "Expected output" })
      .fill("All blocking checks are reported.")
    await editor
      .getByRole("textbox", { name: "Expected tools (comma-separated)" })
      .fill("release_evidence_lookup, check_status")
    await editor
      .getByRole("textbox", { name: "Must contain (one per line)" })
      .fill("blocking\nchecks")
    await editor.getByRole("textbox", { name: "Notes" }).fill("Release gate regression case")
    await editor.getByRole("button", { name: "Save case" }).click()

    await expect(editor).toHaveCount(0)
    await expect(caseList.getByRole("paragraph").filter({ hasText: CASE_INPUT })).toBeVisible()
    await expect(detail).toContainText("v2")

    await saveGate(page, "2.5")

    await expect
      .poll(async () => {
        const datasets = await readDexieRows<PersistedEvalDataset>(page, {
          table: "evalDatasets",
        })
        const cases = await readDexieRows<PersistedEvalCase>(page, { table: "evalCases" })
        return { datasets, cases }
      })
      .toMatchObject({
        datasets: [
          {
            name: DATASET_NAME,
            capability: CAPABILITY,
            version: 2,
            gate: { minPassAt1: 0.8, maxTotalCostUsd: 2.5 },
          },
        ],
        cases: [
          {
            input: CASE_INPUT,
            capability: CAPABILITY,
            split: "regression",
            tags: ["release", "tools"],
            notes: "Release gate regression case",
            reference: {
              expectedOutput: "All blocking checks are reported.",
              expectedTools: ["release_evidence_lookup", "check_status"],
              expectedContains: ["blocking", "checks"],
            },
          },
        ],
      })

    await page.reload({ waitUntil: "domcontentloaded" })
    await openLibrary(page)
    const restoredDetail = page.getByTestId("dataset-detail")
    await expect(restoredDetail.getByRole("heading", { name: DATASET_NAME })).toBeVisible()
    await expect(restoredDetail).toContainText("v2")
    await expect(restoredDetail.getByText("Gated", { exact: true })).toBeVisible()
    await expect(
      page.getByTestId("case-list").getByRole("paragraph").filter({ hasText: CASE_INPUT })
    ).toBeVisible()
  })

  test("blocks standalone Chat before dispatch and reports withheld Workflow output after reopening", async ({
    page,
  }) => {
    const input = "Release ready"
    const workflowId = await seedWorkflow(page, "flow-set", {
      variable: "workflowOnlyValue",
      value: "{{ $trigger.payload.input }}",
    })
    const detail = page.getByTestId("dataset-detail")
    await detail.getByRole("button", { name: "Add case" }).click()
    const editor = page.getByTestId("case-editor")
    await editor.getByRole("textbox", { name: "Input prompt" }).fill(input)
    await editor.getByText("Reference (expected)", { exact: true }).click()
    await editor.getByRole("textbox", { name: "Must contain (one per line)" }).fill("ready")
    await editor.getByRole("button", { name: "Save case" }).click()
    await expect(detail.getByText(input, { exact: true })).toBeVisible()
    await saveGate(page)

    await detail.getByRole("button", { name: "Run", exact: true }).click()
    const run = page.getByRole("dialog", { name: "Run", exact: true })
    const launch = run.getByRole("button", { name: "Run evaluation", exact: true })
    const notice = run.getByText("Requires the desktop app or a paired host.", { exact: true })
    await expect(notice).toBeVisible()
    await expect(launch).toBeDisabled()
    expect(await readDexieRows(page, { table: "evalRuns" })).toEqual([])
    await run.getByRole("combobox", { name: "Target kind" }).click()
    await page.getByRole("option", { name: "Workflow", exact: true }).click()
    await run.getByRole("combobox", { name: "Squad / workflow / twin ID" }).click()
    await page.getByRole("option", { name: "E2E Flow Set", exact: true }).click()
    await run.getByRole("textbox", { name: "Label" }).fill("Local echo")
    await expect(run.getByText("Deterministic scorers only, no judge model")).toBeVisible()
    await expect(run.getByRole("checkbox", { name: "Assertions" })).toBeChecked()
    await expect(notice).toHaveCount(0)
    await expect(launch).toBeEnabled()
    await launch.click()
    const history = detail.getByRole("button", { name: "Open run Local echo" })
    await expect(history).toContainText("Gate inconclusive")
    await expect(history).toContainText("1 ungraded")

    const runs = await readRuns(page, workflowId)
    expect(runs).toMatchObject([{ status: "succeeded" }])
    expect(
      runs[0].events.find((e) => e.type === "step_completed" && e.stepId === "n_set")
    ).toMatchObject({
      payload: { output: { variable: "workflowOnlyValue", value: input } },
    })

    await page.reload({ waitUntil: "domcontentloaded" })
    await openLibrary(page)
    await detail.getByRole("button", { name: "Runs", exact: true }).click()
    await expect(history).toContainText("Gate inconclusive")
    await history.click()
    const report = page.getByTestId("run-detail")
    await expect(report.getByText("0 graded · 1 ungraded")).toBeVisible()
    await expect(report.getByText("Gate inconclusive", { exact: true })).toBeVisible()
    const row = report.getByRole("row").filter({ hasText: input })
    await expect(row.getByRole("cell", { name: "Ungraded", exact: true })).toBeVisible()
    await row.getByRole("button", { name: input }).click()
    const withheld = "[Withheld: personal content of Host owner]"
    await expect(row.getByTestId("case-output")).toHaveText(withheld)

    const cases = await readDexieRows<PersistedEvalCase>(page, { table: "evalCases" })
    expect(cases).toMatchObject([{ input, reference: { expectedContains: ["ready"] } }])
    const reports = await readDexieRows<EvalRunRow>(page, { table: "evalRuns" })
    expect(reports).toMatchObject([
      {
        config: { targetKind: "workflow", targetId: workflowId },
        datasetId: cases[0].datasetId,
        datasetVersion: 2,
        status: "completed",
        gradedCaseCount: 0,
        ungradedCaseCount: 1,
        executionFailureCount: 0,
      },
    ])
    const results = await readDexieRows<EvalRunCaseRow>(page, { table: "evalRunCaseResults" })
    expect(results).toMatchObject([
      {
        runId: reports[0].runId,
        caseId: cases[0].id,
        verdict: "ungraded",
        output: withheld,
        scores: {
          assertion: { status: "errored", error: "Evaluation output unavailable for scoring" },
        },
        attempts: [{ executionStatus: "completed", output: withheld }],
      },
    ])
    expect(JSON.stringify(results)).not.toContain("workflowOnlyValue")
  })
})
