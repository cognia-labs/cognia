/**
 * Thin browser-owned coverage for the Codex-inspired desktop workflow entry
 * points. Native Git, Task Workspace, environment execution, Browser Adjust,
 * and CDP IPC remain owned by the Tauri/Rust suites.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import { completedOnboarding, ensureAppMounted, setCogniaSettings } from "../helpers/db-reset"
import { createActiveWorkspace } from "../helpers/web-workbench"

test.describe("web — Codex-inspired workflow entry", () => {
  test("@smoke @critical browser chat persists selected project execution and exposes workflow controls", async ({
    page,
  }) => {
    await ensureAppMounted(page, { onboarding: "completed" })
    const mockBaseUrl = process.env.E2E_ANTHROPIC_BASE_URL
    if (!mockBaseUrl) throw new Error("Anthropic mock must be started by global setup")
    await setCogniaSettings(page, {
      defaultProvider: "anthropic",
      providerSettings: {
        anthropic: {
          enabled: true,
          apiKey: "test-e2e-key",
          baseURL: `${mockBaseUrl.replace(/\/$/, "")}/v1`,
        },
      },
      ...completedOnboarding,
    })

    const projectId = await createActiveWorkspace(page, "Workflow E2E", "/tmp/cognia-workflow-e2e")

    // The native File → New Conversation item is covered by the Tauri smoke path.
    // Web Playwright exercises the same startNewSession contract through the
    // ordinary New chat entry point, including project execution defaults.
    await page.getByRole("button", { name: "New conversation" }).first().click()
    // The welcome composer creates the conversation on its first send.
    const composer = page.getByRole("textbox", { name: /message/i }).first()
    await expect(composer).toBeVisible({ timeout: 30_000 })
    await page.getByRole("button", { name: "Worktree", exact: true }).click()
    await page.getByTestId("ctxbar-worktree-off").click()
    await page.keyboard.press("Escape")
    const prompt = "Check this workspace"
    const endpoint = new URL("/v1/messages", mockBaseUrl).href
    await composer.fill(prompt)
    const [response] = await Promise.all([
      page.waitForResponse((reply) => {
        if (reply.url().split("?", 1)[0] !== endpoint) return false
        const request = reply.request()
        return request.method() === "POST" && !!request.postData()?.includes(prompt)
      }),
      composer.press("Enter"),
    ])
    expect(response.status()).toBe(200)
    await expect(
      page.getByRole("log").getByText(`[mock-anthropic-echo] ${prompt}`, { exact: true })
    ).toBeVisible()

    await expect
      .poll(async () => {
        const sessions = await page.evaluate(async () => {
          if (!window.__cogniaReadSessions) throw new Error("Session read bridge is unavailable")
          return window.__cogniaReadSessions()
        })
        return sessions.find(
          (row) => row.executionContext?.projectRoot === "/tmp/cognia-workflow-e2e"
        )
      })
      .toMatchObject({
        projectId,
        executionContext: {
          location: "local",
          projectId,
          projectRoot: "/tmp/cognia-workflow-e2e",
          taskWorkspace: { workspaceKey: expect.any(String) },
        },
      })

    const summary = page.getByRole("button", { name: /^Task summary/ })
    if ((await summary.getAttribute("aria-expanded")) !== "true") await summary.click()
    await page
      .getByTestId("session-summary-card")
      .getByRole("button", { name: "Manage task", exact: true })
      .click()
    const settings = page.getByRole("dialog", { name: "Conversation settings" })
    const execution = settings.getByRole("button", { name: /^Execution overrides/ })
    if ((await execution.getAttribute("aria-expanded")) === "false") await execution.click()
    await expect(settings.getByText("Execution workspace")).toBeVisible()
    await expect(settings.getByText("Project environment")).toBeVisible()
    await page.keyboard.press("Escape")

    // The thread browser stays dormant until a subagent exists.
    await expect(page.getByRole("button", { name: "Browse agent threads" })).toHaveCount(0)
  })
})
