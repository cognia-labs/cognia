import { expect, test } from "@/tests/e2e/fixtures/test"

test.describe("web — first-run Vault", () => {
  test("creates a browser account and requires recovery-key acknowledgement", async ({ page }) => {
    await page.goto("/", { waitUntil: "domcontentloaded" })

    const form = page.getByRole("form", { name: "Create local account" })
    await expect(form).toBeVisible({ timeout: 30_000 })
    await form.getByLabel("Account name").fill("Browser E2E")
    await form.getByLabel("Password").fill("correct horse battery")
    await form.getByRole("button", { name: "Create account" }).click()

    const recovery = page.getByTestId("account-vault-recovery")
    await expect(recovery).toBeVisible({ timeout: 30_000 })
    await expect(recovery.locator("code")).toHaveText(/^[A-Za-z0-9_-]{40,}$/)
    const continueButton = recovery.getByTestId("account-vault-recovery-continue")
    await expect(continueButton).toBeDisabled()

    await recovery.getByRole("checkbox").check()
    await continueButton.click()

    // The official build offers cloud sign-in after the local recovery step.
    // Development and E2E builds may go straight to onboarding.
    const offline = page.getByRole("button", { name: "Continue offline" })
    const welcome = page.getByTestId("onboarding-welcome-customise")
    await expect(offline.or(welcome)).toBeVisible()
    if (await offline.isVisible()) {
      await offline.click()
      await expect(offline).toBeHidden()
    }

    // A new account enters setup before the workspace (ADR-0122). Follow the
    // supported defer path so this still proves entry beyond the Vault.
    await expect(page).toHaveURL(/\/onboarding/)
    await welcome.click()
    await expect(page.getByTestId("onboarding-provider")).toBeVisible()
    await page.getByTestId("onboarding-skip").click()
    await expect(page).not.toHaveURL(/\/onboarding/)
    await expect(page.getByTestId("onboarding-finish-bar")).toBeVisible()
    await expect(page.getByTestId("composer-attach-menu")).toBeVisible()
  })
})
