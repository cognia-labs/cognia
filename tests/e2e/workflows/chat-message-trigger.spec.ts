import { expect, test } from "@/tests/e2e/fixtures/test"
import { bootstrapStandaloneWebChat } from "../helpers/db-reset"
import { seedCharacter, seedChatMessageWorkflow } from "../helpers/seed-workflow"
import { openRoute } from "../helpers/wallpaper-legibility"
import {
  assertLatestRunStatus,
  publishWorkflow,
  readRuns,
  readStepOutput,
} from "../helpers/workflow-spec-helpers"

test.describe("chat.message → workflow trigger", () => {
  test("@critical a published chat trigger captures the user's text once", async ({ page }) => {
    const errors: string[] = []
    page.on("pageerror", (err) => errors.push(err.message))
    await bootstrapStandaloneWebChat(page)
    const name = "Workflow listener"
    const characterId = await seedCharacter(page, { name })
    const workflowId = await seedChatMessageWorkflow(page, characterId)
    await publishWorkflow(page, workflowId)
    await page.goto("/", { waitUntil: "domcontentloaded" })
    const welcome = page.getByTestId("welcome-composer")
    await expect(welcome).toBeVisible({ timeout: 30_000 })
    await page.getByRole("button", { name: "More controls", exact: true }).first().click()
    await page.getByRole("button", { name: "Character", exact: true }).click()
    const picker = page.getByRole("dialog", { name: "Pick a character" })
    await picker.getByRole("option", { name }).click()
    await expect(picker).toBeHidden()
    const composer = welcome.getByRole("textbox", { name: /message/i })
    const message = "check the published chat workflow"
    await composer.fill(message)
    await composer.press("Enter")
    await expect(
      page.getByText(/mock-anthropic-echo.*check the published chat workflow/i).first()
    ).toBeVisible()
    await assertLatestRunStatus(page, workflowId)
    expect(await readStepOutput(page, workflowId, "n_capture")).toEqual({
      variable: "message",
      value: message,
    })
    expect(await readRuns(page, workflowId)).toHaveLength(1)
    expect(errors.filter((e) => /WorkflowRuntimeProvider|trigger-bridge/.test(e))).toEqual([])
  })

  test("Settings → Workflows lists the built-in templates", async ({ page }) => {
    // No reset: it would clear the templates, which are only seeded once.
    await openRoute(page, "/settings?section=workflows&wfTab=templates")
    await expect(page.getByRole("tab", { name: "Templates" })).toHaveAttribute(
      "aria-selected",
      "true",
      { timeout: 15_000 }
    )
    await expect(page.getByText("Hello world", { exact: true })).toBeVisible()
  })
})
