/**
 * Mobile E2E: Network settings read boundary (ADR-0056 D6).
 *
 * Both modes show device connectivity. Only a paired phone can inspect
 * Host status, and the desktop owns proxy changes.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"

import { bootstrapCogniaMobile } from "../helpers/db-reset"
import { injectCapacitor } from "../helpers/inject-capacitor"
import {
  companionConfigSecureStorage,
  provisionMockCompanionConfig,
} from "./companion-fixture"

function mockV2BaseUrl(): string {
  const baseUrl = process.env.E2E_V2_BASE_URL
  if (!baseUrl) throw new Error("E2E_V2_BASE_URL is required for Network settings E2E")
  return baseUrl
}

test.describe("mobile — Network settings", () => {
  test("renders live device connectivity while keeping proxy configuration read-only", async ({
    page,
  }) => {
    const companionConfig = await provisionMockCompanionConfig(mockV2BaseUrl())
    await injectCapacitor(page, {
      network: { connected: true, connectionType: "wifi" },
      secureStorage: companionConfigSecureStorage(companionConfig),
    })
    await page.goto("/onboarding")
    await bootstrapCogniaMobile(page, "paired", {}, "/me/network")
    await expect(page.getByTestId("mobile-network-page")).toBeVisible()
    await expect(page.getByTestId("network-status")).toContainText("Online")
    await expect(page.getByTestId("network-type")).toContainText("Wi-Fi")
    await expect(page.getByTestId("network-manage-note")).toBeVisible()
    await expect(page.getByTestId("me-section-network-proxy")).toBeVisible()
    await expect(page.getByTestId("mobile-network-page").getByRole("textbox")).toHaveCount(0)

    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (
              window as unknown as {
                __cogniaCapMock: { getNetworkListenerCount: () => number }
              }
            ).__cogniaCapMock.getNetworkListenerCount()
        )
      )
      .toBeGreaterThan(0)

    await page.evaluate(() => {
      ;(
        window as unknown as {
          __cogniaCapMock: {
            setNetwork: (status: { connected: boolean; connectionType: string }) => void
          }
        }
      ).__cogniaCapMock.setNetwork({ connected: false, connectionType: "none" })
    })
    await expect(page.getByTestId("network-status")).toContainText("Offline")
    await expect(page.getByTestId("network-type")).toContainText("No connection")

    await page.evaluate(() => {
      ;(
        window as unknown as {
          __cogniaCapMock: {
            setNetwork: (status: { connected: boolean; connectionType: string }) => void
          }
        }
      ).__cogniaCapMock.setNetwork({ connected: true, connectionType: "cellular" })
    })
    await expect(page.getByTestId("network-status")).toContainText("Online")
    await expect(page.getByTestId("network-type")).toContainText("Cellular")
  })

  test("shows a standalone phone its own connection and gates what a Host owns", async ({ page }) => {
    await injectCapacitor(page)
    await page.goto("/onboarding")
    await bootstrapCogniaMobile(page, "standalone", {}, "/me/network")
    await expect(page.getByTestId("mobile-network-page")).toBeVisible()
    await expect(page.getByTestId("paired-only-placeholder")).toBeVisible()
    await expect(page.getByTestId("network-status")).toContainText("Online")
    await expect(page.getByTestId("network-host")).toHaveCount(0)
    await expect(page.getByTestId("me-section-network-proxy")).toHaveCount(0)
    await expect(page.getByTestId("network-manage-note")).toHaveCount(0)
  })
})
