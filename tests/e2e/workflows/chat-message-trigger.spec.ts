/**
 * E2E: chat.message → workflow trigger, the half a browser can show.
 *
 * `persistMessages` (`lib/db/messages.ts`) fires `trigger.chat.message` when a
 * new user message lands. Here the runtime provider that listens for it has to
 * mount with the app, and the templates a user starts such a workflow from have
 * to be reachable. The send → run half needs the sidecar and lives in
 * `tests/e2e/tauri/chat-message-trigger.spec.ts`.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import { resetCogniaDb } from "../helpers/db-reset"
import { openRoute } from "../helpers/wallpaper-legibility"

test.describe("chat.message → workflow trigger", () => {
  test("home page mounts (WorkflowRuntimeProvider is wired without crashing)", async ({ page }) => {
    const errors: string[] = []
    page.on("pageerror", (err) => errors.push(err.message))
    await page.goto("/")
    await resetCogniaDb(page)
    await page.goto("/")
    // The provider wraps the app: a crash while it mounts leaves no home page.
    await expect(page.getByTestId("welcome-composer")).toBeVisible({ timeout: 30_000 })
    expect(errors.filter((e) => /WorkflowRuntimeProvider|trigger-bridge/.test(e))).toEqual([])
  })

  test("Settings → Workflows lists the built-in templates", async ({ page }) => {
    // No reset: it would clear the templates, which are only seeded once.
    await openRoute(page, "/settings?section=workflows&wfTab=templates")
    await expect(page.getByRole("tab", { name: "Templates" })).toHaveAttribute(
      "aria-selected",
      "true",
      { timeout: 15_000 }
    )
    await expect(page.getByText("Hello world", { exact: true })).toBeVisible()
  })
})
