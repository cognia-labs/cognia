import { test, expect } from "./fixtures"
import { completedOnboarding, setCogniaSettings } from "../helpers/db-reset"
import { checkDesktopStaging } from "../helpers/source-control-repo"
import { gotoTauri } from "../helpers/tauri-page"

test("@critical Git staging survives reload and unstaging preserves both files and the other staged edit", async ({
  page,
}) => {
  test.setTimeout(120_000)
  await setCogniaSettings(page, completedOnboarding)
  await checkDesktopStaging(page, {
    open: (route) => gotoTauri(page, route),
    reload: () => page.reload({ waitUntil: "domcontentloaded" }),
  })
  await expect(page.locator("body")).toHaveAttribute("data-app-shell", "true")
})
