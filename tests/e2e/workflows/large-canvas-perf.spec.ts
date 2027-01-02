/**
 * 500-node dense Visual Workflow under a 4x CPU slowdown (Gap 5).
 *
 * Walks the editor's hot paths in a real Chromium and requires each one to
 * arrive on screen: first open, selection with its inspector, a node drag, a
 * zoom, the ELK auto-layout and a burst of run events. How long each took is
 * attached to the report; the numbers depend on the machine, so none of them
 * passes or fails the test.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import { waitForPluginRuntimeReady } from "../helpers/db-reset"
import { seedRawWorkflow, seedRun } from "../helpers/seed-workflow"
import { prepareWorkflowPage } from "../helpers/workflow-spec-helpers"

const WIDTH = 20
const CPU_SLOWDOWN = 4

/** Layers of 20 nodes, each wired to three nodes of the next layer. */
function denseGraph(count: number) {
  const nodes = Array.from({ length: count }, (_, i) => {
    const isHead = i === 0
    return {
      id: `n_${i}`,
      type: isHead ? "trigger.manual" : i % 4 === 0 ? "ai.prompt" : "flow.set",
      typeVersion: 1,
      position: { x: Math.floor(i / WIDTH) * 300, y: (i % WIDTH) * 120 },
      data: {
        label: `Node ${i}`,
        params: isHead
          ? {}
          : i % 4 === 0
            ? { userPrompt: `Analyze ${i}` }
            : { variable: `k_${i}`, value: `v_${i}` },
      },
    }
  })
  const edges = nodes.slice(0, count - WIDTH).flatMap((node, i) => {
    const nextLayer = (Math.floor(i / WIDTH) + 1) * WIDTH
    return [0, 1, 3].map((step) => {
      const target = `n_${nextLayer + (((i % WIDTH) + step) % WIDTH)}`
      return { id: `e_${i}_${step}`, source: node.id, target }
    })
  })
  return { name: `Dense graph (${count})`, nodes, edges }
}

test.describe("workflow editor — 500-node dense graph performance (CPU 4x)", () => {
  test.beforeEach(prepareWorkflowPage)

  test("opens, selects, drags, zooms, lays out and shows run events", async ({
    page,
    context,
  }, testInfo) => {
    test.setTimeout(180_000)
    const dense = denseGraph(500)
    const workflowId = await seedRawWorkflow(page, dense)

    await page.addInitScript((rate) => {
      window.__cogniaE2ECpuSlowdown = rate
      const longTasks: number[] = []
      ;(window as { __wfLongTasks?: number[] }).__wfLongTasks = longTasks
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) longTasks.push(entry.duration)
      }).observe({ entryTypes: ["longtask"] })
    }, CPU_SLOWDOWN)
    const cdp = await context.newCDPSession(page)
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: CPU_SLOWDOWN })

    const timings: Record<string, number> = {}
    const measure = async (step: string, act: () => Promise<void>) => {
      const start = Date.now()
      await act()
      timings[step] = Date.now() - start
    }
    const node = page.locator('.react-flow__node[data-id="n_0"]')
    const viewport = page.locator(".react-flow__viewport")
    const transformOf = (target: typeof node) =>
      target.evaluate((el) => (el as HTMLElement).style.transform)

    await measure("firstOpenMs", async () => {
      await page.goto(`/workflows/editor?id=${encodeURIComponent(workflowId)}`)
      await expect(node).toBeVisible({ timeout: 60_000 })
    })
    await measure("pluginWaitMs", () => waitForPluginRuntimeReady(page, 80_000))

    await measure("selectInspectorMs", async () => {
      await node.click()
      await expect(page.getByTestId("workflow-inspector").locator("#ins-label")).toHaveValue(
        dense.nodes[0].data.label
      )
    })

    const beforeDrag = await transformOf(node)
    await measure("dragMs", async () => {
      const box = (await node.boundingBox())!
      const from = { x: box.x + box.width / 2, y: box.y + box.height / 2 }
      await page.mouse.move(from.x, from.y)
      await page.mouse.down()
      await page.mouse.move(from.x + 48, from.y + 64, { steps: 10 })
      await page.mouse.up()
      await expect.poll(() => transformOf(node)).not.toBe(beforeDrag)
    })

    const beforeZoom = await transformOf(viewport)
    await measure("zoomMs", async () => {
      await page.getByRole("button", { name: "Zoom out" }).click()
      await expect.poll(() => transformOf(viewport)).not.toBe(beforeZoom)
    })

    // The canvas renders only the nodes in view, and the layout decides which
    // those are, so both remaining steps look at whatever is on screen.
    const rendered = page.locator(".react-flow__node")
    const seededAt = Object.fromEntries(
      dense.nodes.map(({ id, position }) => [id, `translate(${position.x}px, ${position.y}px)`])
    )
    const countRendered = () =>
      rendered.evaluateAll((elements, seeded) => {
        const inPlace = elements.filter(
          (el) => (el as HTMLElement).style.transform === seeded[(el as HTMLElement).dataset.id!]
        )
        return { total: elements.length, inPlace: inPlace.length }
      }, seededAt)
    expect((await countRendered()).inPlace).toBeGreaterThan(0)
    await measure("layoutMs", async () => {
      await page.getByTestId("workflow-auto-layout").click()
      await expect
        .poll(
          async () => {
            const { total, inPlace } = await countRendered()
            return total > 0 && inPlace === 0
          },
          { timeout: 60_000 }
        )
        .toBe(true)
    })

    await measure("runEventsMs", async () => {
      // Every node reports a finished step: the view may still be settling, so
      // which nodes end up on screen is not known here.
      const steps = dense.nodes.map((entry) => entry.id)
      await seedRun(page, workflowId, "running", steps)
      await expect(rendered.getByTestId("wf-node-status-succeeded").first()).toBeVisible({
        timeout: 30_000,
      })
    })

    const longTasks = await page.evaluate(
      () => (window as { __wfLongTasks?: number[] }).__wfLongTasks ?? []
    )
    await testInfo.attach("timings", {
      body: JSON.stringify({ ...timings, longTasks }, null, 2),
      contentType: "application/json",
    })
  })
})
