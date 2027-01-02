/**
 * E2E: manual pairing when LAN discovery yields no candidates.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import {
  createOwnerPairPayload,
  mockV2BaseUrl,
  openPairDiscovery,
  pairWithMockHost,
} from "./companion-fixture"

test.describe("mobile — pairing without discovery", () => {
  test("an empty scan still allows the user to enter an invitation and pair", async ({ page }) => {
    await openPairDiscovery(page, { mdnsResults: [] })
    await expect(page.getByText("No servers detected", { exact: true })).toBeVisible({
      timeout: 15_000,
    })
    await page.getByRole("button", { name: "Enter manually" }).click()
    await expect(page.getByTestId("pair-payload")).toBeEmpty()
    await page.getByTestId("pair-payload").fill(createOwnerPairPayload(mockV2BaseUrl()))
    await pairWithMockHost(page.getByTestId("pair-submit"))
  })
})
