/**
 * E2E: QR scan happy path — pair via a canonical cgnp3 Owner invitation.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import {
  createOwnerPairPayload,
  mockV2BaseUrl,
  openPairDiscovery,
  pairWithMockHost,
} from "./companion-fixture"

test.describe("mobile — QR scan (happy path)", () => {
  test("@critical scanning a valid pair payload registers and advances to the paired step", async ({
    page,
  }) => {
    await openPairDiscovery(page, {
      barcodeResult: { rawValue: createOwnerPairPayload(mockV2BaseUrl()) },
    })
    await pairWithMockHost(page.getByRole("button", { name: "Scan QR code", exact: true }))
    await expect(page.getByTestId("pair-health-card")).toBeVisible()
  })
})
