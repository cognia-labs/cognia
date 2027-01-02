/** Author a custom skill, verify its lifecycle and check what the chat provider receives. */

import { expect, test, type Page } from "@/tests/e2e/fixtures/test"

import { readDexieRow, ensureAppMounted, setCogniaSettings } from "../helpers/db-reset"
import { pickSkills, seedSkill } from "../helpers/seed-workflow"
import { createMockAnthropicServer } from "../mocks/anthropic/server"

const SKILL_NAME = "E2E Release Evidence"
const SKILL_INSTRUCTIONS =
  "Gather test, build, and governance evidence before declaring a release ready."
const INITIAL_DESCRIPTION = "Collects release verification evidence"
const UPDATED_DESCRIPTION = "Collects durable release verification evidence"

function skillRow(page: Page) {
  return page.getByTestId("skill-list").getByRole("button", { name: new RegExp(SKILL_NAME) })
}

function skillHeading(page: Page) {
  return page.getByRole("heading", { name: SKILL_NAME, level: 2 })
}

/** The switch in the header of the opened skill. */
function availability(page: Page) {
  return page.getByRole("switch", { name: "Enabled", exact: true })
}

async function createSkill(page: Page) {
  await page.getByRole("button", { name: "New", exact: true }).click()

  const createSheet = page.getByRole("dialog", { name: "Create" })
  await createSheet.getByPlaceholder("Cite sources", { exact: true }).fill(SKILL_NAME)
  await createSheet.getByPlaceholder("cite-sources", { exact: true }).fill("e2e-release-evidence")
  await createSheet
    .getByPlaceholder("What this skill does and when to use it")
    .fill(INITIAL_DESCRIPTION)
  await createSheet
    .getByPlaceholder(
      "Append-only system-prompt augmentation. The user can disable this per conversation."
    )
    .fill(SKILL_INSTRUCTIONS)
  await createSheet.getByRole("button", { name: "Create", exact: true }).click()

  await expect(createSheet).toBeHidden()
  await expect(skillRow(page)).toHaveCount(1)
  await skillRow(page).click()
  await expect(skillHeading(page)).toBeVisible()
  await expect(skillHeading(page).locator("..")).toContainText(INITIAL_DESCRIPTION)

  await expect(availability(page)).toBeChecked()
}

async function openChat(page: Page, baseURL: string) {
  await setCogniaSettings(page, {
    defaultProvider: "anthropic",
    providerSettings: {
      anthropic: { enabled: true, apiKey: "test-e2e-key", baseURL: `${baseURL}/v1` },
    },
    onboardingProgress: {
      version: 2,
      path: "completed",
      completedAt: "2026-01-01T00:00:00.000Z",
    },
  })
  await page.goto("/", { waitUntil: "domcontentloaded" })
  await expect(page.getByTestId("welcome-composer")).toBeVisible()
}

function streamedTurns(server: ReturnType<typeof createMockAnthropicServer>, prompt: string) {
  return server.messagesCalls.filter(
    (call) => call.stream && JSON.stringify(call.messages.at(-1)?.content ?? "").includes(prompt)
  )
}

test.describe("skills — management lifecycle", () => {
  test.beforeEach(async ({ page }) => {
    await ensureAppMounted(page, { entry: "/skills", onboarding: "completed" })
    await expect(page.getByRole("heading", { name: "Skills" })).toBeVisible()
  })

  test("@critical creates, disables, restores, enables, and edits a skill", async ({ page }) => {
    await createSkill(page)
    await availability(page).click()
    await expect(availability(page)).not.toBeChecked()

    await page.reload({ waitUntil: "domcontentloaded" })
    await expect(page.getByRole("heading", { name: "Skills" })).toBeVisible()
    await skillRow(page).click()
    await expect(availability(page)).not.toBeChecked()
    await availability(page).click()
    await expect(availability(page)).toBeChecked()

    await page.getByTestId("skill-open-in-editor").click()
    await page.getByRole("button", { name: "Skill settings", exact: true }).click()

    const settingsSheet = page.getByRole("dialog", { name: "Skill settings" })
    const description = settingsSheet.getByPlaceholder("What this skill does and when to use it")
    await expect(description).toHaveValue(INITIAL_DESCRIPTION)
    await description.fill(UPDATED_DESCRIPTION)
    await settingsSheet.getByRole("button", { name: "Save", exact: true }).click()
    await expect(settingsSheet).toBeHidden()

    await page.getByRole("tab", { name: "My Skills", exact: true }).click()
    await skillRow(page).click()
    await expect(skillHeading(page).locator("..")).toContainText(UPDATED_DESCRIPTION)

    await page.reload({ waitUntil: "domcontentloaded" })
    await skillRow(page).click()
    await expect(skillHeading(page).locator("..")).toContainText(UPDATED_DESCRIPTION)
    await expect(availability(page)).toBeChecked()
  })

  test("sends only the still-enabled pick to the configured provider for one turn", async ({
    page,
  }) => {
    const server = createMockAnthropicServer()
    await server.start()
    try {
      await createSkill(page)
      const revoked = {
        name: "Withdrawn checklist",
        body: "Collect the old deployment manifest as well.",
      }
      const revokedId = await seedSkill(page, revoked)
      await openChat(page, server.baseUrl)
      await pickSkills(page, SKILL_NAME, revoked.name)

      const library = await page.context().newPage()
      try {
        await library.goto("/skills", { waitUntil: "domcontentloaded" })
        await library
          .getByTestId("skill-list")
          .getByRole("button", { name: new RegExp(revoked.name) })
          .click()
        await expect(availability(library)).toBeChecked()
        await availability(library).click()
        await expect(availability(library)).not.toBeChecked()
        await expect
          .poll(() => readDexieRow(page, { table: "skills", key: revokedId }))
          .toMatchObject({ status: "disabled" })
      } finally {
        await library.close()
      }

      const composer = page.getByRole("textbox", { name: /message/i }).first()
      async function send(prompt: string, includeSkill: boolean) {
        await composer.fill(prompt)
        await composer.press("Enter")
        await expect(
          page.getByRole("log").getByText(`[mock-anthropic-echo] ${prompt}`, { exact: true })
        ).toBeVisible()
        await expect(page.getByRole("button", { name: "Send", exact: true }).first()).toBeVisible()
        const turns = streamedTurns(server, prompt)
        expect(
          turns.map((call) => {
            const system = JSON.stringify(call.system ?? "")
            return {
              enabled: system.includes(SKILL_INSTRUCTIONS),
              disabled: system.includes(revoked.body),
            }
          }),
          "Skill instructions on the streamed request for this turn"
        ).toEqual([{ enabled: includeSkill, disabled: false }])
      }

      await send("Check this release", true)
      await send("List deployment dates", false)
    } finally {
      await server.stop()
    }
  })
})
