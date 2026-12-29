/**
 * Standalone browser → AI SDK thread → Standard remains effective and the
 * unavailable Minimal choice explains why. A staged approval must still reach
 * the composer. This fixture neither sends a model request nor runs a command.
 */
import { expect, test } from "@/tests/e2e/fixtures/test"
import { ensureAppMounted, setCogniaSettings, waitForTestGlobals } from "../helpers/db-reset"

test("standalone AI SDK keeps shell-backed modes unavailable and surfaces approvals @critical", async ({
  page,
}) => {
  test.setTimeout(180_000)
  await page.goto("/", { waitUntil: "domcontentloaded" })
  await ensureAppMounted(page)
  await setCogniaSettings(page, {
    onboardingProgress: { version: 2, path: "completed", completedAt: "2026-12-13T00:00:00.000Z" },
    aiSdkRuntime: { engineMode: "minimal" },
  })
  await page.goto("about:blank")
  await page.goto("/settings?section=agents", { waitUntil: "domcontentloaded" })
  await page.getByRole("button", { name: "Engines & installs" }).click()
  const runtime = page.locator('[data-setting-id="ai-sdk-runtime"]')
  await expect(runtime.getByRole("heading", { name: "AI SDK runtime" })).toBeVisible()
  await expect(runtime.getByText(/Requires the desktop app/)).toBeVisible()
  await expect(runtime.getByRole("switch", { name: "Suspend minimal mode" })).toBeDisabled()
  await expect(runtime.getByRole("combobox", { name: "Runtime meter" })).toBeDisabled()

  await page.goto("about:blank")
  await page.goto("/", { waitUntil: "domcontentloaded" })
  await waitForTestGlobals(page, 30_000)
  const sessionId = await page.evaluate(async () => {
    const input = { command: "echo approval-preview" }
    const { sessionId } = await window.__cogniaSeedStagedConversation!({
      title: "AI SDK mode check",
      stages: [
        {
          kind: "append",
          message: {
            id: "mode-user",
            role: "user",
            parts: [{ type: "text", text: "Preview a command." }],
          },
        },
        {
          kind: "append",
          message: {
            id: "mode-assistant",
            role: "assistant",
            parts: [
              { type: "tool-Bash", toolCallId: "mode-preview", state: "approval-requested", input },
            ],
          },
        },
        { kind: "approval", toolName: "Bash", toolCallId: "mode-preview", input },
      ],
    })
    // Keep the staged controller alive across the client-side navigation.
    const router = (window as unknown as { next?: { router?: { push: (href: string) => void } } })
      .next?.router
    if (!router) throw new Error("window.next.router is not available")
    router.push(`/?session=${sessionId}`)
    return sessionId
  })
  await expect(page.locator('[data-slot="chat-surface-stage"]')).toBeVisible({ timeout: 20_000 })
  await page.evaluate((id) => window.__cogniaAdvanceStage!(id), sessionId)
  await expect(page.getByTestId("message-shell").first()).toContainText("Preview a command.")
  await page.getByTestId("agent-runtime-trigger").click()
  await page.getByTestId("runtime-builtin:ai-sdk").click()
  await page.getByTestId("composer-toolbar-more").click()
  const mode = page.getByRole("combobox", { name: "Mode", exact: true })
  await expect(mode).toHaveText("Standard")
  await mode.click()
  await expect(page.getByRole("option", { name: /Minimal.*desktop/i })).toHaveAttribute(
    "aria-disabled",
    "true"
  )
  await expect(page.getByRole("option", { name: "Pure" })).toHaveCount(0)
  await page.keyboard.press("Escape")
  await page.keyboard.press("Escape")
  await page.evaluate(async (id) => {
    await window.__cogniaAdvanceStage!(id)
    await window.__cogniaAdvanceStage!(id)
  }, sessionId)
  const decision = page.getByRole("region", { name: "Pending session decision", exact: true })
  await expect(decision).toContainText("echo approval-preview")
  await expect(decision.getByTestId("decision-allow")).toBeEnabled()
})
