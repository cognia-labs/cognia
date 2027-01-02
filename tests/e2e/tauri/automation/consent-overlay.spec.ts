/** Exercise the real permission gate, broker, overlay and backend outcome. */
import { randomUUID } from "node:crypto"
import type { Page } from "@playwright/test"
import { MIN_CONSENT_TIMEOUT_MS } from "@/lib/automation/consent-durations"
import { invokeTauri } from "../../helpers/tauri-page"
import { test, expect } from "./fixtures"

const command = "automation_e2e_consent_probe"

function beginProbe(page: Page, sessionKey: string) {
  const operationId = randomUUID()
  let outcome: { value: string } | { error: string } | undefined
  void invokeTauri<string>(page, command, { sessionKey, operationId }).then(
    (value) => {
      outcome = { value }
    },
    (error: unknown) => {
      outcome = { error: error instanceof Error ? error.message : String(error) }
    }
  )
  return {
    operationId,
    allowed: () => expect.poll(() => outcome).toEqual({ value: operationId }),
    denied: (error: RegExp, timeout = 5_000) =>
      expect.poll(() => outcome, { timeout }).toEqual({ error: expect.stringMatching(error) }),
  }
}

const pending = (page: Page) => page.evaluate(() => window.__cogniaE2EAutomation!.consentPending())

const overlay = (page: Page) =>
  page.getByRole("dialog", { name: /automation consent|自动化操作确认/i })

/** A prompt that follows another takes no answer until it has been turned to. */
const review = (page: Page) =>
  overlay(page)
    .getByRole("button", { name: /^(Review this request|查看这个请求)$/ })
    .click()

test.describe("real automation consent", () => {
  test.beforeEach(async ({ page, automationSettings }) => {
    // The fixture restores the settings it handed out.
    void automationSettings
    await page.evaluate(async () => {
      const api = window.__cogniaE2EAutomation!
      await api.setEnabled(true)
      await api.settingsSet({
        consentTimeoutMs: 30_000,
        perSurface: { workflow: { tier: "perCall" } },
      })
    })
  })

  test("recovers an emitted request after delayed listener registration without reloading", async ({
    page,
  }) => {
    try {
      expect(
        await page.evaluate(() =>
          window.__cogniaE2ERestartLocalTransport!({ delayConsentListener: true })
        )
      ).toBe(true)
      await page.waitForFunction(() => window.__consentListenerGate?.held)
      const probe = beginProbe(page, "e2e-before-listen")
      await expect
        .poll(() =>
          page.evaluate(async () => (await window.__cogniaE2EAutomation!.consentPending()).length)
        )
        .toBe(1)
      await expect(overlay(page)).toBeHidden()
      await page.evaluate(() => window.__consentListenerGate!.release())
      await expect(overlay(page)).toBeVisible()
      await overlay(page)
        .getByRole("button", { name: /^(Allow once|本次允许)$/ })
        .click()
      await probe.allowed()
      expect(
        await page.evaluate(
          async () => (await window.__cogniaE2EAutomation!.consentPending()).length
        )
      ).toBe(0)
    } finally {
      await page.evaluate(() => window.__consentListenerGate?.release())
    }
  })

  test("recovers a pending broker request on the first mount after reload", async ({ page }) => {
    const auditIds = await page.evaluate(async () => {
      const api = window.__cogniaE2EAutomation!
      await api.settingsSet({ consentTimeoutMs: 60_000 })
      return (await api.auditSnapshot()).map((entry) => entry.id)
    })
    try {
      expect(
        await page.evaluate(() =>
          window.__cogniaE2ERestartLocalTransport!({ delayConsentListener: true })
        )
      ).toBe(true)
      await page.waitForFunction(() => window.__consentListenerGate?.held)
      beginProbe(page, "e2e-before-mount")
      await expect
        .poll(() =>
          page.evaluate(async () => (await window.__cogniaE2EAutomation!.consentPending()).length)
        )
        .toBe(1)
      await expect(overlay(page)).toBeHidden()
      // The broker outlives this document. The new overlay must recover the
      // already emitted request without an SDK mutation or a second broadcast.
      const pendingIds = await page.evaluate(async () =>
        (await window.__cogniaE2EAutomation!.consentPending()).map((request) => request.id)
      )
      await page.reload()
      await page.waitForFunction(() => Boolean(window.__cogniaE2EAutomation))
      expect(
        await page.evaluate(async () =>
          (await window.__cogniaE2EAutomation!.consentPending()).map((request) => request.id)
        )
      ).toEqual(pendingIds)
      await expect(overlay(page)).toBeVisible()
      await overlay(page)
        .getByRole("button", { name: /^(Allow once|本次允许)$/ })
        .click()
      // The old document's IPC Promise is gone; the native audit is the
      // authoritative completion evidence across this reload.
      await expect
        .poll(() =>
          page.evaluate(
            async ({ before, command }) =>
              (await window.__cogniaE2EAutomation!.auditSnapshot()).some(
                (entry) =>
                  !before.includes(entry.id) &&
                  entry.command === command &&
                  entry.surface === "workflow" &&
                  entry.decision === "consent" &&
                  !entry.error
              ),
            { before: auditIds, command }
          )
        )
        .toBe(true)
      expect(
        await page.evaluate(
          async () => (await window.__cogniaE2EAutomation!.consentPending()).length
        )
      ).toBe(0)
    } finally {
      await page.evaluate(() => window.__consentListenerGate?.release())
    }
  })

  test("identical independent calls retain separate consent requests", async ({ page }) => {
    const first = beginProbe(page, "e2e-concurrent-identical")
    const second = beginProbe(page, "e2e-concurrent-identical")
    await expect
      .poll(() =>
        page.evaluate(async () => (await window.__cogniaE2EAutomation!.consentPending()).length)
      )
      .toBe(2)
    for (const remaining of [1, 0]) {
      if (remaining === 0) {
        await expect(
          overlay(page).getByRole("button", { name: /^(Allow once|本次允许)$/ })
        ).toBeDisabled()
        await review(page)
      }
      await overlay(page)
        .getByRole("button", { name: /^(Reject|拒绝)$/ })
        .click()
      await expect
        .poll(() =>
          page.evaluate(async () => (await window.__cogniaE2EAutomation!.consentPending()).length)
        )
        .toBe(remaining)
    }
    await Promise.all([first.denied(/USER_DECLINED/), second.denied(/USER_DECLINED/)])
  })

  test("@critical cancelling one operation leaves the earlier prompt actionable", async ({
    page,
  }) => {
    const sessionKey = "e2e-cancel-one"
    const first = beginProbe(page, sessionKey)
    await expect(overlay(page)).toBeVisible()
    const original = await pending(page)
    expect(original).toHaveLength(1)
    expect(original[0]).toMatchObject({ command, surface: "workflow", sessionKey })
    expect(original[0].thumbnail ?? null).toBeNull()
    const second = beginProbe(page, sessionKey)
    await expect.poll(() => pending(page)).toHaveLength(2)
    await invokeTauri(page, "desktop_cancel_operation", { operationId: second.operationId })
    await second.denied(/automation execution scope expired or was revoked/i)
    await expect
      .poll(async () => (await pending(page)).map(({ id }) => id))
      .toEqual([original[0].id])
    expect(await page.evaluate(() => window.__cogniaE2EAutomation!.killSwitchEngaged())).toBe(false)
    await overlay(page)
      .getByRole("button", { name: /^(Allow once|本次允许)$/ })
      .click()
    await first.allowed()
    await expect(overlay(page)).toBeHidden()
    expect(await pending(page)).toHaveLength(0)
  })

  test("Allow once reaches the backend and does not grant the next call", async ({ page }) => {
    const probe = beginProbe(page, "e2e-allow-once")
    await expect(overlay(page)).toBeVisible()
    await overlay(page)
      .getByRole("button", { name: /^(Allow once|本次允许)$/ })
      .click()
    await probe.allowed()
    const nextProbe = beginProbe(page, "e2e-allow-once")
    await expect(overlay(page)).toBeVisible()
    await review(page)
    await overlay(page)
      .getByRole("button", { name: /^(Reject|拒绝)$/ })
      .click()
    await nextProbe.denied(/USER_DECLINED/)
  })

  for (const name of [/^(Reject|拒绝)$/, /^(Close|关闭)$/]) {
    test(`${name.source} denies the pending call`, async ({ page }) => {
      const nextProbe = beginProbe(page, "e2e-deny")
      await expect(overlay(page)).toBeVisible()
      await overlay(page).getByRole("button", { name }).click()
      await nextProbe.denied(/USER_DECLINED/)
      await expect(overlay(page)).toBeHidden()
    })
  }

  test("a timed session grant is scoped to its original session", async ({ page }) => {
    const probe = beginProbe(page, "e2e-granted-session")
    await expect(overlay(page)).toBeVisible()
    await overlay(page)
      .getByRole("button", { name: /^(15 min|15 分钟)$/ })
      .click()
    await probe.allowed()
    const withinGrant = beginProbe(page, "e2e-granted-session")
    await withinGrant.allowed()
    await expect(overlay(page)).toBeHidden()
    const nextProbe = beginProbe(page, "e2e-different-session")
    await expect(overlay(page)).toBeVisible()
    await review(page)
    await overlay(page)
      .getByRole("button", { name: /^(Reject|拒绝)$/ })
      .click()
    await nextProbe.denied(/USER_DECLINED/)
  })

  test("unanswered prompt times out without reaching the backend", async ({ page }) => {
    await page.evaluate(
      (consentTimeoutMs) => window.__cogniaE2EAutomation!.settingsSet({ consentTimeoutMs }),
      MIN_CONSENT_TIMEOUT_MS
    )
    const probe = beginProbe(page, "e2e-timeout")
    await expect(overlay(page)).toBeVisible()
    await probe.denied(/USER_DECLINED/, MIN_CONSENT_TIMEOUT_MS + 5_000)
    await expect(overlay(page)).toBeHidden()
  })

  test("the kill switch withdraws a pending prompt", async ({ page }) => {
    const probe = beginProbe(page, "e2e-kill")
    await expect(overlay(page)).toBeVisible()
    await page.evaluate(() => window.__cogniaE2EAutomation!.killSwitch())
    // Nothing is left to approve: the call ends and its prompt closes.
    await expect(overlay(page)).toBeHidden()
    await probe.denied(/KILL_SWITCH_ACTIVE/)
    expect(await page.evaluate(() => window.__cogniaE2EAutomation!.killSwitchEngaged())).toBe(true)
  })
})
