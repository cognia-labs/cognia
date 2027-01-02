import { expect, test } from "./fixtures"
import { configureTauriChat } from "../helpers/tauri-chat"
import { gotoTauri } from "../helpers/tauri-page"
import { resetCogniaDb, waitForTestGlobals } from "../helpers/db-reset"
import { seedCharacter, seedChatMessageWorkflow } from "../helpers/seed-workflow"
import {
  assertLatestRunStatus,
  publishWorkflow,
  readRuns,
  readStepOutput,
} from "../helpers/workflow-spec-helpers"

test("@critical a character chat triggers a published workflow once in the desktop shell", async ({
  page,
}) => {
  await resetCogniaDb(page)
  await configureTauriChat(page)
  const name = "Workflow listener"
  const characterId = await seedCharacter(page, { name })
  const workflowId = await seedChatMessageWorkflow(page, characterId)
  await publishWorkflow(page, workflowId)
  await gotoTauri(page, "/")
  await waitForTestGlobals(page, 30_000, true)
  const welcome = page.getByTestId("welcome-composer")
  await expect(welcome).toBeVisible()
  await page.getByRole("button", { name: "More controls", exact: true }).first().click()
  await page.getByRole("button", { name: "Character", exact: true }).click()
  const picker = page.getByRole("dialog", { name: "Pick a character" })
  await picker.getByRole("option", { name }).click()
  await expect(picker).toBeHidden()
  const composer = welcome.getByRole("textbox", { name: /message/i })
  const message = "hello workflow trigger"
  await composer.fill(message)
  await composer.press("Enter")
  await expect(page.getByText(/mock-anthropic-echo.*hello workflow trigger/i).first()).toBeVisible({
    timeout: 60_000,
  })
  await expect(page.getByTestId("composer-stop")).toHaveCount(0)
  await assertLatestRunStatus(page, workflowId)
  expect(await readStepOutput(page, workflowId, "n_capture")).toEqual({
    variable: "message",
    value: message,
  })
  const runs = await readRuns(page, workflowId)
  expect(runs).toHaveLength(1)
  await gotoTauri(page, `/workflows/runs?id=${workflowId}`)
  await page.getByTestId(`runs-actions-${runs[0].id}`).click()
  await page.getByRole("menuitem", { name: "Open", exact: true }).click()
  await expect(page.getByTestId("timeline-row-n_capture")).toBeVisible()
})
