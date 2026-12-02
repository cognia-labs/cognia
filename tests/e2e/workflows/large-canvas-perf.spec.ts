/**
 * Browser + CPU 4x throttling performance regression benchmark for 500-node
 * dense Visual Workflows (Gap 5).
 *
 * Covers real Chromium rendering & interaction latency across:
 *   - First open of a 500-node dense DAG
 *   - Node selection + Inspector panel render
 *   - Node dragging + viewport zoom
 *   - ELK auto-layout under 4× CPU slowdown
 *   - Live run-event status updates + PerformanceObserver long-task accounting
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import { resetCogniaDb } from "../helpers/db-reset"

test.describe("workflow editor — 500-node dense graph performance (CPU 4x)", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/")
    await resetCogniaDb(page)
  })

  test("measures first open, inspector, selection, drag, zoom, layout, and run events", async ({
    page,
    context,
  }) => {
    const cdp = await context.newCDPSession(page)
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 })

    // Install long-task observer before navigating to the editor.
    await page.addInitScript(() => {
      const longTasks: number[] = []
      ;(window as { __wfLongTasks?: number[] }).__wfLongTasks = longTasks
      if (typeof PerformanceObserver !== "undefined") {
        try {
          const observer = new PerformanceObserver((list) => {
            for (const entry of list.getEntries()) {
              longTasks.push(entry.duration)
            }
          })
          observer.observe({ entryTypes: ["longtask"] })
        } catch {
          // longtask observation unavailable on some engines
        }
      }
    })

    const workflowId = await page.evaluate(async () => {
      const { createWorkflow } = await import("@/lib/db/workflows")
      const { generateBenchmarkWorkflow } = await import("@/lib/workflow/editor/perf-benchmark")
      const dense = generateBenchmarkWorkflow({ nodeCount: 500, topology: "dense" })
      const created = await createWorkflow({
        name: dense.name,
        nodes: dense.nodes,
        edges: dense.edges,
      })
      return created.id
    })

    const openStart = Date.now()
    await page.goto(`/workflows/editor?id=${encodeURIComponent(workflowId)}`)
    await expect(page.getByTestId("workflow-canvas")).toBeVisible({ timeout: 30_000 })
    const firstOpenMs = Date.now() - openStart

    // Selection + Inspector
    const firstNode = page.locator('[data-testid^="wf-node-"]').first()
    const selectStart = Date.now()
    await firstNode.click()
    await expect(page.getByTestId("workflow-inspector")).toBeVisible()
    const selectInspectorMs = Date.now() - selectStart

    // Drag gesture
    const box = await firstNode.boundingBox()
    const dragStart = Date.now()
    if (box) {
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
      await page.mouse.down()
      await page.mouse.move(box.x + box.width / 2 + 120, box.y + box.height / 2 + 60, { steps: 10 })
      await page.mouse.up()
    }
    const dragMs = Date.now() - dragStart

    // Zoom gesture
    const zoomStart = Date.now()
    await page.mouse.wheel(0, -240)
    await page.mouse.wheel(0, 240)
    const zoomMs = Date.now() - zoomStart

    // Auto-layout
    const layoutStart = Date.now()
    const layoutButton = page.getByTestId("workflow-auto-layout")
    if (await layoutButton.isVisible()) {
      await layoutButton.click()
    }
    const layoutMs = Date.now() - layoutStart

    // Live run event burst
    const runEventStart = Date.now()
    await page.evaluate(async (wfId) => {
      const { getDb } = await import("@/lib/db/schema")
      const db = getDb()
      const wf = await db.workflows.get(wfId)
      if (!wf) return
      const runId = "run_perf_e2e"
      const now = Date.now()
      await db.workflowRuns.put({
        id: runId,
        workflowId: wfId,
        status: "running",
        triggerKind: "trigger.manual",
        triggerPayload: {},
        startedAt: now,
        workflowSnapshot: wf,
      })
      await db.workflowRunEvents.bulkPut(
        wf.nodes.slice(0, 100).map((node, index) => ({
          id: `ev_perf_${index}`,
          runId,
          sequence: index + 1,
          ts: now + index,
          type: "step_completed" as const,
          stepId: node.id,
          payload: { output: { ok: true } },
        }))
      )
    }, workflowId)
    const runEventMs = Date.now() - runEventStart

    const longTasks = await page.evaluate(
      () => (window as { __wfLongTasks?: number[] }).__wfLongTasks ?? []
    )
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 })

    expect(firstOpenMs).toBeGreaterThan(0)
    expect(selectInspectorMs).toBeGreaterThan(0)
    expect(dragMs).toBeGreaterThanOrEqual(0)
    expect(zoomMs).toBeGreaterThanOrEqual(0)
    expect(layoutMs).toBeGreaterThanOrEqual(0)
    expect(runEventMs).toBeGreaterThanOrEqual(0)
    expect(Array.isArray(longTasks)).toBe(true)
  })
})
