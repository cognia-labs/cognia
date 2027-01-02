import { expect, test, type Page } from "@/tests/e2e/fixtures/test"
import {
  createBrowserAccount,
  pairThroughUi,
  unlockBrowserAccount,
  vaultPassword,
} from "../../real-e2e/helpers/pairing"
import { expectHomeDraft } from "../helpers/reopen-conversation"
import { createOwnerPairPayload, serveBrowserCompanion } from "../mobile/companion-fixture"
import { createMockCompanionServer, MOCK_COMPANION_HOST_ID } from "../mobile/mock-v2-server"

async function deferSetup(page: Page) {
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
}

test.describe("web — first-run Vault", () => {
  test("@critical creates a browser account, acknowledges recovery and unlocks the same workspace", async ({
    page,
  }) => {
    const password = "correct horse battery"
    await page.goto("/", { waitUntil: "domcontentloaded" })

    const form = page.getByRole("form", { name: "Create local account" })
    await expect(form).toBeVisible({ timeout: 30_000 })
    await form.getByLabel("Account name").fill("Browser E2E")
    await form.getByLabel("Password").fill(password)
    await form.getByRole("button", { name: "Create account" }).click()

    const recovery = page.getByTestId("account-vault-recovery")
    await expect(recovery).toBeVisible({ timeout: 30_000 })
    await expect(recovery.locator("code")).toHaveText(/^[A-Za-z0-9_-]{40,}$/)
    const continueButton = recovery.getByTestId("account-vault-recovery-continue")
    await expect(continueButton).toBeDisabled()

    await recovery.getByRole("checkbox").check()
    await continueButton.click()

    await deferSetup(page)

    await page.getByTestId("rail-account").click()
    const account = page.getByTestId("rail-account-menu-name")
    await expect(account).toHaveAttribute("data-name-source", "local-profile")
    await expect(account).toHaveText("Browser E2E (Local profile name)")
    await page.getByTestId("rail-account-lock").click()
    const locked = page.getByRole("region", { name: "Unlock local account" })
    await expect(locked).toBeVisible()
    await expect(locked.getByRole("heading", { name: "Unlock Browser E2E" })).toBeVisible()
    await expect(page.getByTestId("composer-attach-menu")).toHaveCount(0)
    await locked.getByLabel("Password", { exact: true }).fill(password)
    await locked.getByRole("button", { name: "Unlock", exact: true }).click()
    await expect(locked).toBeHidden()
    await expect(page.getByTestId("composer-attach-menu")).toBeVisible()
    await expect(page.getByTestId("onboarding-finish-bar")).toBeVisible()
    await expect(recovery).toHaveCount(0)
  })

  test("@critical keeps unsent drafts separate when switching local accounts", async ({ page }) => {
    const pageErrors: string[] = []
    page.on("pageerror", (error) => pageErrors.push(error.name))
    const first = "Morning"
    const second = "Evening"
    const firstDraft = "Bring the map\nReturn before dusk"
    const secondDraft = "明天检查潮汐\nPack the lantern"
    const home = page.getByTestId("welcome-composer").getByRole("textbox", { name: /message/i })
    const unlockAs = async (label: string) => {
      await page.getByTestId("rail-account").click()
      await page.getByTestId("rail-account-lock").click()
      await expect(home).toHaveCount(0)
      await page.getByTestId("account-lock-screen-picker").click()
      await page.getByRole("menuitemradio", { name: label, exact: true }).click()
      await expect(page.getByTestId("account-lock-screen-picker")).toHaveAccessibleName(
        `${label}, switch account`
      )
      await unlockBrowserAccount(page, label)
      await expect(page.getByTestId("rail-account")).toHaveAccessibleName(
        `Account menu for ${label}`
      )
    }

    await createBrowserAccount(page, first, "/")
    await deferSetup(page)
    await home.fill(firstDraft)
    await expectHomeDraft(page, true)

    await page.getByTestId("rail-account").click()
    await page.getByTestId("rail-account-manage").click()
    await page.getByTestId("account-create-toggle").click()
    const form = page.getByRole("form", { name: "New local account" })
    await form.getByLabel("New account name").fill(second)
    await form.getByLabel("New account password").fill(vaultPassword)
    await form.getByRole("button", { name: "Create account", exact: true }).click()
    const recovery = page.getByTestId("account-vault-recovery")
    await recovery.getByRole("checkbox").check()
    await recovery.getByTestId("account-vault-recovery-continue").click()
    await expect(home).toHaveValue(firstDraft)

    await page.getByTestId("rail-account").click()
    await page.getByTestId("rail-account-manage").click()
    await page.getByTestId("account-list").getByText(second, { exact: true }).click()
    await page.getByTestId("account-detail-switch").click()
    const switchForm = page.getByRole("form", { name: "Switch to this account" })
    await switchForm.getByLabel("Password", { exact: true }).fill(vaultPassword)
    await switchForm.getByRole("button", { name: "Switch", exact: true }).click()
    await deferSetup(page)
    await expect(page.getByTestId("rail-account")).toHaveAccessibleName(
      `Account menu for ${second}`
    )
    await expect(home).toHaveValue("")
    await expectHomeDraft(page, false)
    await home.fill(secondDraft)
    await expectHomeDraft(page, true)

    await unlockAs(first)
    await expect(home).toHaveValue(firstDraft)
    await unlockAs(second)
    await expect(home).toHaveValue(secondDraft)
    expect(pageErrors).toEqual([])
  })
})

test.describe("web — browser pairing", () => {
  test.use({ serviceWorkers: "block" })

  test("@critical the paired Host and registered device survive a Vault reload", async ({
    page,
  }) => {
    const server = createMockCompanionServer()
    await server.start(0)
    try {
      server.setPairScenario({ kind: "ok", serverVersion: "9.9.9" })
      const label = "Browser pairing"
      await createBrowserAccount(page, label)
      const readTarget = () => page.evaluate(() => window.__cogniaE2ECompanion?.runtime())
      await expect.poll(readTarget).toMatchObject({ targetId: "web-standalone", deviceId: null })
      const local = await readTarget()
      const input = page.getByTestId("pair-payload")
      await input.fill(createOwnerPairPayload(server.baseUrl))
      await page.getByTestId("pair-submit").click()
      const failure = page.getByTestId("pair-error")
      await expect(failure).toContainText("incompatible with event replay")
      await expect(failure.getByTestId("pair-invitation-spent")).toBeVisible()
      await expect.poll(readTarget).toEqual(local)
      await failure.getByRole("button", { name: "Paste a new invitation" }).click()
      await expect(input).toHaveValue("")

      const events = await serveBrowserCompanion(page, server.baseUrl)
      await pairThroughUi(page, createOwnerPairPayload(server.baseUrl))
      await expect.poll(events.streamsReady).toBeGreaterThan(0)
      const active = await readTarget()
      expect(active).toMatchObject({
        accountId: local!.accountId,
        targetId: MOCK_COMPANION_HOST_ID,
        deviceId: expect.stringMatching(/\S/),
        baseUrl: server.baseUrl,
      })
      expect(server.registrationAttempts).toHaveLength(2)
      const manifests = () =>
        server.rpcCalls.filter((call) => call.command === "host_feature_manifest").length
      const beforeReload = manifests()
      expect(beforeReload).toBeGreaterThanOrEqual(2)

      await page.reload({ waitUntil: "domcontentloaded" })
      const beforeUnlock = events.streamsReady()
      await unlockBrowserAccount(page, label)
      await expect.poll(readTarget).toEqual(active)
      await expect.poll(manifests).toBeGreaterThan(beforeReload)
      await expect.poll(events.streamsReady).toBeGreaterThan(beforeUnlock)
      expect(server.registrationAttempts).toHaveLength(2)
    } finally {
      await server.stop()
    }
  })
})
