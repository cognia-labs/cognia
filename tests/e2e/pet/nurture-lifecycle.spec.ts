/** Browser Pet entry preserves the desktop-only/pairing boundary; native lifecycle lives in tauri/pet. */
import { expect, test } from "@/tests/e2e/fixtures/test"
import { resetCogniaDb } from "../helpers/db-reset"

test("the browser explains the unpaired desktop Pet boundary and returns to chat", async ({
  page,
}) => {
  await page.goto("/")
  await resetCogniaDb(page)
  await page.goto("/settings?section=pet", { waitUntil: "domcontentloaded" })
  const unavailable = page.getByTestId("pet-console-unavailable")
  await expect(unavailable).toBeVisible()
  await expect(unavailable).toHaveAttribute("data-reason", "unpaired")
  await expect(
    unavailable.getByText(
      "Your pet lives in the Cognia desktop app. Pair this device with it to feed, play with and chat to your pet from here."
    )
  ).toBeVisible()
  await expect(page.getByTestId("pet-hatch")).toHaveCount(0)
  await expect(page.getByTestId("pet-action-grid")).toHaveCount(0)
  await unavailable.getByRole("link", { name: "Back to conversations", exact: true }).click()
  await expect(page).toHaveURL(/\/$/)
})
