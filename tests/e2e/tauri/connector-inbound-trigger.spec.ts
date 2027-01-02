import { expect, test } from "./fixtures"
import { gotoTauri } from "../helpers/tauri-page"
import { withTelegramAdapter } from "../helpers/tauri-telegram"
import { resetCogniaDb } from "../helpers/db-reset"
import { seedRawWorkflow } from "../helpers/seed-workflow"
import {
  assertLatestRunStatus,
  publishWorkflow,
  readRuns,
  readStepOutput,
} from "../helpers/workflow-spec-helpers"
import { makeTelegramUpdate } from "../connectors/telegram-mock-server"

test("@critical a desktop Telegram update reaches the published connector workflow once", async ({
  page,
}) => {
  test.setTimeout(120_000)
  await resetCogniaDb(page)
  const adapterId = await page.evaluate(async () => (await window.__cogniaE2ETelegram!()).id)
  const workflowId = await seedRawWorkflow(page, {
    name: "Capture Telegram update",
    nodes: [
      {
        id: "n_inbound",
        type: "trigger.connector.inbound",
        typeVersion: 1,
        position: { x: 60, y: 80 },
        data: { label: "Telegram inbound", params: { adapterId } },
      },
      {
        id: "n_capture",
        type: "flow.set",
        typeVersion: 1,
        position: { x: 340, y: 80 },
        data: {
          label: "Capture",
          params: { variable: "message", value: "{{ $trigger.payload.plainText }}" },
        },
      },
    ],
    edges: [{ id: "e1", source: "n_inbound", target: "n_capture" }],
  })
  await publishWorkflow(page, workflowId)
  expect(await readRuns(page, workflowId)).toHaveLength(0)
  const message = "hello connector trigger"
  await withTelegramAdapter(page, "manual", async (server) => {
    const updateId = server.pushUpdate(makeTelegramUpdate(message, 555, 777))
    await assertLatestRunStatus(page, workflowId)
    expect(await readStepOutput(page, workflowId, "n_capture")).toEqual({
      variable: "message",
      value: message,
    })
    await expect.poll(() => server.confirmedOffset).toBe(updateId + 1)
  })
  const runs = await readRuns(page, workflowId)
  expect(runs).toHaveLength(1)
  await gotoTauri(page, `/workflows/runs?id=${workflowId}`)
  await expect(page.getByTestId(`runs-select-${runs[0].id}`)).toBeVisible()
})
