/**
 * Shared assertions + flow helpers used by the per-node-family specs in
 * `tests/e2e/workflows/nodes/**`. Each helper assumes the editor route is
 * already open (`/workflows/<id>`) unless otherwise noted.
 *
 * Don't add executor-specific logic here — keep this module focused on
 * editor interactions (canvas, inspector, toolbar, run-history navigation).
 */

import { expect, type Locator, type Page } from "@playwright/test"
import { waitForTestGlobals } from "./db-reset"

export interface NodeAssertion {
  /** The full kind string, e.g. "ai.prompt". */
  kind: string
  /** Optional label override the seed sets on the node. */
  label?: string
}

/** Containers draw their own frame, named after the node's id. */
const CONTAINER_TEST_IDS: Record<string, RegExp> = {
  "flow.loop": /^wf-loop-container-/,
  "annotation.group": /^wf-group-container-/,
}

function canvasNode(page: Page, kind: string): Locator {
  return page.getByTestId(CONTAINER_TEST_IDS[kind] ?? `wf-node-${kind}`).first()
}

/** Assert the named workflow node renders on the canvas. */
export async function assertNodeOnCanvas(page: Page, node: NodeAssertion): Promise<void> {
  await expect(canvasNode(page, node.kind)).toBeVisible({ timeout: 15_000 })
  if (node.label) {
    await expect(canvasNode(page, node.kind)).toContainText(node.label)
  }
}

/** Click the first node of the given kind so the inspector opens. */
export async function openNodeInspector(page: Page, kind: string): Promise<void> {
  // A container's middle belongs to the nodes inside it; its header is its own.
  await canvasNode(page, kind).click(
    kind in CONTAINER_TEST_IDS ? { position: { x: 60, y: 16 } } : {}
  )
  await expect(page.getByTestId("workflow-inspector")).toBeVisible()
}

/**
 * Fill an inspector input by its `params` key.
 *
 * Inspector forms do NOT share a single id convention — each node-config form
 * picks its own prefix (`#http-method`, `#wh-status`, …) and the SchemaForm
 * fallback uses a random `useId()`. The one form-agnostic anchor is the
 * `data-field="<param>"` attribute that `Field` stamps on every field wrapper
 * (`components/.../forms/shared.tsx`). We scope to that wrapper and target the
 * inner editable control. `#ins-<param>` is kept as a first guess for the rare
 * field that does id by param name.
 */
export async function fillInspectorField(
  page: Page,
  paramId: string,
  value: string
): Promise<void> {
  const direct = page.locator(`#ins-${paramId}`)
  const scoped = page
    .locator(`[data-field="${paramId}"]`)
    .locator("input, textarea, [contenteditable='true']")
  const locator = (await direct.count()) ? direct.first() : scoped.first()
  await expect(locator).toBeVisible()
  await locator.fill(value)
}

/** Assert an inspector field currently holds `value` (same locator strategy
 *  as {@link fillInspectorField}). The read-back half of a persist
 *  round-trip: fill → save → reopen → expectInspectorFieldValue.
 *
 *  Input/textarea fields are read with toHaveValue; several inspector params
 *  (expression-capable ones like `tag`) render as a CodeMirror
 *  contenteditable instead, where value semantics don't exist — those are
 *  read as text content. */
export async function expectInspectorFieldValue(
  page: Page,
  paramId: string,
  value: string
): Promise<void> {
  const directInput = page.locator(`input#ins-${paramId}, textarea#ins-${paramId}`).first()
  const wrapper = page.locator(`[data-field="${paramId}"]`)
  const scopedInput = wrapper.locator("input, textarea").first()
  const scopedEditable = wrapper.locator("[contenteditable='true']").first()

  if (await directInput.count()) {
    await expect(directInput).toHaveValue(value)
    return
  }
  if (await scopedInput.count()) {
    await expect(scopedInput).toHaveValue(value)
    return
  }
  await expect(scopedEditable).toBeVisible()
  await expect(scopedEditable).toContainText(value)
}

/** Save the unsaved change through the toolbar. Save is only offered while
 *  there is one, so a spec has to edit something before it calls this. */
export async function saveWorkflow(page: Page): Promise<void> {
  await page.getByTestId("workflow-save").click()
  await expect(
    page.getByTestId("workflow-toolbar").getByText("Saved", { exact: true })
  ).toBeVisible()
}

/** Pick an item of the toolbar's "More" menu by its test id. */
export async function pickToolbarMenuItem(page: Page, itemTestId: string): Promise<void> {
  await page.getByTestId("workflow-overflow").click()
  await page.getByTestId(itemTestId).click()
}

/** Edit the node whose inspector is open, save, and expect the edit back after
 *  a reload. The name is the one field every node kind has. */
export async function expectNodeEditSurvivesReload(
  page: Page,
  workflowId: string,
  kind: string
): Promise<void> {
  const name = page.getByTestId("workflow-inspector").locator("#ins-label")
  await name.fill(`${kind} edited`)
  await saveWorkflow(page)
  await reopenAndAssertNode(page, workflowId, { kind })
  await openNodeInspector(page, kind)
  await expect(name).toHaveValue(`${kind} edited`)
}

/** Click the toolbar Run button. Optionally wait for a run-status indicator. */
export async function triggerRun(
  page: Page,
  options: { waitForStatus?: boolean } = {}
): Promise<void> {
  const runBtn = page.getByTestId("workflow-run")
  await expect(runBtn).toBeVisible()
  await runBtn.click()
  if (options.waitForStatus !== false) {
    // The run status pill shows up once the orchestrator emits the first event.
    await expect(page.getByTestId(/wf-node-status-/).first()).toBeVisible({ timeout: 20_000 })
  }
}

/** A run record read straight from Dexie, including the embedded per-step
 *  event log. Mirrors the shape `editor-multi-step-orchestration.spec.ts`
 *  reads (`run.events[].stepId`). */
export interface RunRecord {
  id: string
  status: "succeeded" | "failed" | "running" | string
  startedAt?: number
  completedAt?: number
  /** Run-level error (set when `status === "failed"`), read from the run row. */
  error?: unknown
  /** Per-step timeline, read from the `workflowRunEvents` table (oldest → newest). */
  events: Array<{
    stepId?: string
    type?: string
    status?: string
    [key: string]: unknown
  }>
}

/** Read every run for a workflow (oldest → newest) directly from Dexie,
 *  including the embedded events. Use this to assert REAL run outcomes —
 *  status, output, which branch arm ran, iteration counts — instead of the
 *  weak "some status pill is visible somewhere" check. */
export async function readRuns(page: Page, workflowId: string): Promise<RunRecord[]> {
  // Routes through the `__cogniaReadRuns` bridge (runs in the app bundle),
  // which a new document wires some time after the editor is usable.
  await waitForTestGlobals(page, 30_000)
  return page.evaluate(async (wfId) => {
    const w = window as Window & {
      __cogniaReadRuns?: (id: string) => Promise<RunRecord[]>
    }
    if (typeof w.__cogniaReadRuns !== "function") {
      throw new Error("window.__cogniaReadRuns is not wired")
    }
    return w.__cogniaReadRuns(wfId)
  }, workflowId)
}

/** The most recently started run for a workflow, or null if none has landed. */
export async function readLatestRun(page: Page, workflowId: string): Promise<RunRecord | null> {
  const runs = await readRuns(page, workflowId)
  return runs.length ? runs[runs.length - 1] : null
}

/** What a step of the latest run put out when it completed; undefined if it never did. */
export async function readStepOutput(
  page: Page,
  workflowId: string,
  stepId: string
): Promise<unknown> {
  const run = await readLatestRun(page, workflowId)
  const completed = run?.events.find((e) => e.type === "step_completed" && e.stepId === stepId)
  return (completed?.payload as { output?: unknown } | undefined)?.output
}

/** Publish through the editor, so the workflow has a version a formal run can use. */
export async function publishWorkflow(page: Page, workflowId: string): Promise<void> {
  await page.goto(`/workflows/editor?id=${workflowId}`)
  await expect(page.getByTestId("workflow-canvas")).toBeVisible()
  await page.getByTestId("context-workbench").getByRole("button", { name: "Open panel" }).click()
  await page.getByRole("menuitem", { name: "Settings", exact: true }).click()
  await page.getByTestId("workflow-publish-button").click()
  await expect(page.getByTestId("deployment-summary")).toBeVisible()
}

/** Navigate to the workflow's runs page and assert the most recent run row
 *  matches the expected status.
 *
 *  Binds to the ACTUAL latest run row read from Dexie (not "any matching pill
 *  is visible"), so a node that silently stops running — leaving a stale
 *  succeeded pill on screen — is now caught. */
export async function assertLatestRunStatus(
  page: Page,
  workflowId: string,
  status: "succeeded" | "failed" | "running" = "succeeded"
): Promise<void> {
  // Reads the actual latest run row from the account-scoped Dexie db via the
  // bridge — no dependency on navigating to (and cold-compiling) the runs page,
  // and binds to the real run status rather than "some pill is visible".
  // On a terminal mismatch the poll surfaces the run's error so a failure
  // reads as "failed: <executor error>" instead of a bare status diff.
  await expect
    .poll(
      async () => {
        const run = await readLatestRun(page, workflowId)
        if (!run) return undefined
        if (run.status === status) return status
        const terminal = run.status === "succeeded" || run.status === "failed"
        return terminal && run.error
          ? `${run.status}: ${JSON.stringify(run.error).slice(0, 400)}`
          : run.status
      },
      { timeout: 30_000 }
    )
    .toBe(status)
}

/** Reload the editor route and confirm the canvas comes back with the same node. */
export async function reopenAndAssertNode(
  page: Page,
  workflowId: string,
  node: NodeAssertion
): Promise<void> {
  await page.goto(`/workflows/editor?id=${workflowId}`)
  await assertNodeOnCanvas(page, node)
}

/** Drag a node kind from the sidebar onto the canvas by clicking the sidebar
 *  entry (which falls back to a center-of-canvas drop in the editor). */
export async function addNodeFromSidebar(page: Page, kind: string): Promise<void> {
  const sidebarItem = page.getByTestId(`wf-sidebar-${kind}`).first()
  await expect(sidebarItem).toBeVisible()
  await sidebarItem.click()
  await assertNodeOnCanvas(page, { kind })
}

/** Delete the currently-selected node via the inspector footer button. */
export async function deleteSelectedNode(page: Page): Promise<void> {
  await page.getByRole("button", { name: /delete node/i }).click()
}
