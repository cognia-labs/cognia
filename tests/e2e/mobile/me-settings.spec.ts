/**
 * E2E: mobile Me page — account card, settings rows, and the unpaired CTA.
 *
 * Binds to real testids (me-page / account-card / me-row-*). An earlier
 * version asserted getByTestId("me-pairing-status") — a testid no product
 * code ever rendered — rescued by an `.or(getByText(/pairing/))` fallback.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import { bootstrapStandaloneMobile } from "../helpers/db-reset"

test.describe("mobile — me page", () => {
  test("renders account card, settings rows, and the pair CTA when unpaired", async ({ page }) => {
    await bootstrapStandaloneMobile(page, undefined, "/me")
    await expect(page.getByTestId("me-page")).toBeVisible({ timeout: 15_000 })
    await expect(page.getByTestId("account-card")).toBeVisible()
    // Data-driven settings rows from me-entries.ts — profile is unconditional.
    await expect(page.getByTestId("me-row-profile")).toBeVisible()
    await expect(page.getByTestId("me-row-model-catalog")).toBeVisible()
    await expect(page.getByRole("button", { name: "No desktop Host paired" })).toBeDisabled()
    await expect(page.getByTestId("me-row-pair")).toBeVisible()
  })
})
