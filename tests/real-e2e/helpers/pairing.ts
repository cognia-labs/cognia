import { expect, type Page } from "@playwright/test"

import { decodePairPayload } from "../../../lib/qr/pair-payload"
import { setCogniaSettings } from "../../e2e/helpers/db-reset"

export const vaultPassword = "cognia-real-e2e-password"

export const providerFixture = {
  baseURL: process.env.COGNIA_REAL_PROVIDER_URL ?? "http://anthropic-fixture:4010",
  apiKey: "web-headless-e2e-key",
}

export async function createBrowserAccount(
  page: Page,
  label: string,
  route: "/" | "/pair" = "/pair"
): Promise<void> {
  // Create the account on the destination route. A full navigation after
  // creation intentionally locks the browser vault again, so pairing must
  // continue in the same unlocked document.
  await page.goto(route, { waitUntil: "domcontentloaded" })
  const form = page.getByRole("form", { name: "Create local account" })
  await form.getByLabel("Account name").fill(label)
  await form.getByLabel("Password").fill(vaultPassword)
  await form.getByRole("button", { name: "Create account" }).click()

  const recovery = page.getByTestId("account-vault-recovery")
  await expect(recovery).toBeVisible()
  await recovery.getByRole("checkbox").check()
  await page.getByTestId("account-vault-recovery-continue").click()
}

export async function unlockBrowserAccount(page: Page, label: string): Promise<void> {
  const locked = page.getByRole("region", { name: "Unlock local account" })
  await expect(locked.getByRole("heading", { name: `Unlock ${label}`, exact: true })).toBeVisible()
  await locked.getByLabel("Password", { exact: true }).fill(vaultPassword)
  await locked.getByRole("button", { name: "Unlock", exact: true }).click()
  await expect(locked).toBeHidden()
}

export async function pairThroughUi(page: Page, payload: string): Promise<string> {
  const decoded = decodePairPayload(payload)
  if (decoded.kind !== "ok") throw new Error(`Pairing invitation is unavailable (${decoded.kind})`)
  const targetId = decoded.payload.hostId
  await expect(page.getByTestId("pair-onboarding")).toHaveAttribute("data-step", "pair")
  await page.getByTestId("pair-payload").fill(payload)
  await page.getByTestId("pair-submit").click()
  const failure = page.getByTestId("pair-error")
  await expect(
    page.locator('[data-testid="pair-onboarding"][data-step="paired"]').or(failure)
  ).toBeVisible()
  if (await failure.isVisible())
    throw new Error(`Pairing failed (${await failure.getAttribute("data-kind")})`)
  await expect(page.getByTestId("pair-onboarding")).toHaveAttribute("data-step", "paired")
  await expect
    .poll(
      () =>
        page.evaluate(async () => {
          const companion = window.__cogniaE2ECompanion
          const runtime = await companion?.runtime()
          return {
            targetId: runtime?.targetId,
            registered: Boolean(runtime?.deviceId),
            state: runtime?.deviceId ? companion?.connectionState() : null,
          }
        }),
      { timeout: 30_000 }
    )
    .toEqual({ targetId, registered: true, state: "connected" })
  return targetId
}

export async function createPairedAccount(
  page: Page,
  label: string,
  payload: string
): Promise<string> {
  await createBrowserAccount(page, label)
  return pairThroughUi(page, payload)
}

export async function openPairedComposer(page: Page, runtime: "ai-sdk" | "claude-agent-sdk") {
  await page.getByTestId("pair-continue-cta").click()
  await page.getByTestId("onboarding-welcome-cta").click()
  const model = "claude-sonnet-4-6"
  const provider = "dual-host-fixture"
  await setCogniaSettings(page, {
    composerAssistance: { suggestions: { starters: false, followUps: false } },
    ...(runtime === "claude-agent-sdk"
      ? {
          defaultProvider: provider,
          defaultModel: model,
          customProviders: [
            {
              id: provider,
              providerId: provider,
              enabled: true,
              customName: "Dual Host Fixture",
              isCustom: true,
              apiProtocol: "anthropic",
              customModels: [model],
              ...providerFixture,
            },
          ],
        }
      : {
          defaultProvider: "anthropic",
          providerSettings: { anthropic: { ...providerFixture, enabled: true } },
        }),
  })
  await page.getByTestId("onboarding-skip").click()
  await page.waitForURL((url) => url.pathname === "/")
  const composer = page.getByRole("textbox", { name: /message/i }).first()
  await expect(composer).toBeVisible()
  const picker = page.getByTestId("agent-runtime-trigger")
  const selected = page.getByTestId(`runtime-builtin:${runtime}`)
  await picker.click()
  await selected.click()
  await expect(selected).toBeHidden()
  await picker.click()
  await expect(selected).toHaveAttribute("aria-current", "true")
  await page.keyboard.press("Escape")
  await expect(selected).toBeHidden()
  await page.waitForFunction(() => window.__cogniaE2ECompanion!.connectionState() === "connected")
  return composer
}
