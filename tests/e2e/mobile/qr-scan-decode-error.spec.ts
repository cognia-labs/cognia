/**
 * E2E: QR scan decode error — malformed payload surfaces the error UI.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import {
  createOwnerPairPayload,
  mockV2BaseUrl,
  openPairDiscovery,
  pairWithMockHost,
} from "./companion-fixture"

test.describe("mobile — QR scan (decode error)", () => {
  test("malformed QR payload stays on step 2 and the next scan can complete pairing", async ({
    page,
  }) => {
    await openPairDiscovery(page, { barcodeResult: { rawValue: "not a pair payload" } })
    let registrations = 0
    page.on("request", (request) => {
      if (request.method() === "POST" && request.url().endsWith("/api/auth/device/register"))
        registrations++
    })
    await page.getByRole("button", { name: "Scan QR code", exact: true }).click()
    await expect(page.getByTestId("pair-error-title")).toHaveText(
      "That isn't a pairing invitation",
      { timeout: 15_000 }
    )
    // Nothing was sent, so another scan can start from here.
    const scan = page.getByRole("button", { name: "Scan QR", exact: true })
    await expect(scan).toBeEnabled()
    await expect(page.getByTestId("pair-onboarding")).toHaveAttribute("data-step", "pair")
    expect(registrations).toBe(0)
    await page.evaluate((payload) => {
      const mock = (
        window as unknown as { __cogniaCapMock: { setBarcodeResult(value: string): void } }
      ).__cogniaCapMock
      mock.setBarcodeResult(payload)
    }, createOwnerPairPayload(mockV2BaseUrl()))
    await pairWithMockHost(scan)
    expect(registrations).toBe(1)
  })
})
