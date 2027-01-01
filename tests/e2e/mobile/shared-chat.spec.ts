import { expect, test } from "@/tests/e2e/fixtures/test"
import { bootstrapCogniaMobile } from "../helpers/db-reset"
import { injectCapacitor } from "../helpers/inject-capacitor"
import { installCollabScenario } from "../helpers/shared-chat"

// Keep the mock collaboration transport owned by Playwright: the production
// service worker otherwise forwards requests outside page.route interception.
test.use({ serviceWorkers: "block" })

test.describe("mobile — shared AI chat", () => {
  test("@critical converts only when asked, and says when the phone is offline", async ({ page, context }) => {
    await injectCapacitor(page, { platform: "android" })
    const scenario = await installCollabScenario(page)
    await page.goto("/")
    const mockBaseUrl = process.env.E2E_ANTHROPIC_BASE_URL
    if (!mockBaseUrl) throw new Error("Anthropic mock must be started by global setup")
    await bootstrapCogniaMobile(page, "standalone", {
      onboardingProgress: { version: 2, path: "completed", completedAt: "2026-09-07T00:00:00.000Z" },
      defaultProvider: "anthropic",
      providerSettings: { anthropic: { enabled: true, apiKey: "test-e2e-key", baseURL: `${mockBaseUrl}/v1` } },
    })
    // The top bar's ✎ (ADR-0270 §12): the Glance quick tile is on the rich welcome only.
    await page.getByTestId("mobile-new-conversation").click()
    const composer = page.getByTestId("welcome-composer").getByRole("textbox", { name: /message/i })
    await composer.fill("Private mobile history before sharing")
    await composer.press("Enter")
    await expect(page.getByText(/mock-anthropic-echo.*Private mobile history before sharing/i).first()).toBeVisible({ timeout: 30_000 })
    await expect(page.getByRole("button", { name: "Send", exact: true }).first()).toBeVisible()

    // A private conversation is shared from its ⋮ menu (ADR-0270 §12).
    const openShareControls = async () => {
      await page.getByTestId("mobile-actions-trigger").click()
      await page.getByTestId("mobile-action-share").click()
      await page.getByTestId("mobile-share-invite").click()
    }

    const openShareHistory = async () => {
      await openShareControls()
      await page.getByRole("radio", { name: "Share the full history" }).click()
      await expect(page.getByText("Everyone invited later can read the full history")).toBeVisible()
    }
    const convert = page.getByRole("button", { name: "Convert and share full history" })

    // Offline the page says so, and leaves the decision to the person.
    await context.setOffline(true)
    await openShareHistory()
    await expect(page.getByText(/This device reports no network connection/)).toBeVisible()
    await page.keyboard.press("Escape")
    await expect(convert).toHaveCount(0)
    expect(scenario.session).toBeNull()

    await context.setOffline(false)
    await openShareHistory()
    await expect(page.getByText(/This device reports no network connection/)).toHaveCount(0)
    expect(scenario.events).toHaveLength(0)
    await convert.click()
    const review = page.getByRole("alertdialog", { name: "Share the full history?" })
    await expect(review.getByText(/2 messages and 0 attachments/i)).toBeVisible()
    expect(scenario.events).toHaveLength(0)
    await review.getByRole("button", { name: "Share history", exact: true }).click()
    await expect
      .poll(() => scenario.events.filter((event) => event.kind === "message.created").length)
      .toBe(2)
    await expect(page.getByText(/conversation is now shared/i)).toBeVisible()
  })
})
