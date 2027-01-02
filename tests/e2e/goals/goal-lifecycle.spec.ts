/**
 * Browser E2E: Goals product lifecycle.
 *
 * This owns the portable management contract on `/goals`: create through the
 * real quick-create UI, observe the open goal, pause it, verify the persisted
 * lifecycle audit in the inspector, restore the paused state after a full
 * reload, then resume and stop it (through the stop confirmation) into
 * durable history. A separate case runs the chat and judge through a local
 * provider and checks the resulting activity in the inspector.
 *
 * Runs at the default desktop viewport, so a selected goal opens as the
 * console's inspector pane (`GoalDetailPanel`) beside the list, not a sheet.
 */

import type { Goal } from "@cognia/plugin-contract/types/goal"
import { expect, test, type Page } from "@/tests/e2e/fixtures/test"
import { ensureAppMounted, readDexieRows, setCogniaSettings } from "../helpers/db-reset"
import { createMockAnthropicServer } from "../mocks/anthropic/server"

const OBJECTIVE = "Keep the release checklist current and verifiable"

async function openChatGoal(page: Page, provider: string, objective: string) {
  await setCogniaSettings(page, {
    defaultProvider: "anthropic",
    providerSettings: {
      anthropic: { enabled: true, apiKey: "test-e2e-key", baseURL: `${provider}/v1` },
    },
  })
  await createGoal(page, objective)
  const sessionId = new URL(page.url()).searchParams.get("session")
  const composer = page.getByRole("textbox", { name: /message/i }).first()
  return {
    readGoal: async () =>
      (await readDexieRows<Goal>(page, { table: "chatGoals" })).find(
        (row) => row.sessionId === sessionId
      ),
    send: async (message: string, reply: string) => {
      await composer.fill(message)
      await composer.press("Enter")
      await expect(page.getByRole("log").getByText(reply, { exact: true })).toBeVisible()
    },
  }
}

async function createGoal(page: Page, objective: string) {
  await page.getByTestId("goal-console-header").getByTestId("goal-quick-create-trigger").click()

  const createDialog = page.getByTestId("goal-quick-create-dialog")
  await createDialog.getByTestId("goal-quick-create-objective").fill(objective)
  await createDialog.getByTestId("goal-quick-create-submit").click()

  // Creating a goal opens the new conversation the loop runs in.
  await expect(page).toHaveURL(/\/\?session=[^&]+$/)
}

test.describe("goals — product lifecycle", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/goals", { waitUntil: "domcontentloaded" })
    await ensureAppMounted(page, { onboarding: "completed" })
    await expect(page.getByTestId("goal-console")).toBeVisible()
  })

  test(
    "@critical creates, pauses, restores, resumes, and stops a goal",
    { annotation: { type: "playground-case", description: "goals.lifecycle" } },
    async ({ page }) => {
      await createGoal(page, OBJECTIVE)
      await page.goBack({ waitUntil: "domcontentloaded" })
      await expect(page).toHaveURL(/\/goals$/)

      const goalRow = page.getByTestId("goal-list-row").filter({ hasText: OBJECTIVE })
      await expect(goalRow).toHaveCount(1)
      await expect(goalRow.getByTestId("goal-status-chip")).toHaveAttribute("data-status", "active")
      await goalRow.getByTestId("goal-control-pause").click()

      await expect(goalRow.getByTestId("goal-status-chip")).toHaveAttribute("data-status", "paused")
      await expect(goalRow.getByTestId("goal-control-resume")).toBeVisible()
      await expect(goalRow.getByTestId("goal-control-pause")).toHaveCount(0)

      // Selecting the row opens it in the inspector and puts it in the address.
      await goalRow.getByTestId("goal-list-row-select").click()
      await expect(page).toHaveURL(/[?&]goal=/)
      const inspector = page.getByTestId("goal-detail-panel")
      await expect(inspector).toBeVisible()
      await expect(inspector).toContainText(OBJECTIVE)
      await inspector.getByTestId("goal-tab-activity").click()

      const activity = inspector.getByTestId("goal-activity-list")
      await expect(activity.locator('[data-kind="goal_created"]')).toHaveCount(1)
      await expect(activity).toContainText("Goal created")
      await expect(activity.locator('[data-kind="user_paused"]')).toHaveCount(1, {
        timeout: 20_000,
      })
      await expect(activity).toContainText("Paused")
      await expect(activity).toContainText("User paused")

      // Closing the inspector clears the selection from the address.
      await inspector.getByTestId("goal-detail-close").click()
      await expect(inspector).toHaveCount(0)
      await expect(page).not.toHaveURL(/[?&]goal=/)

      await page.reload({ waitUntil: "domcontentloaded" })

      const restoredRow = page.getByTestId("goal-list-row").filter({ hasText: OBJECTIVE })
      await expect(restoredRow).toHaveCount(1)
      await expect(restoredRow.getByTestId("goal-status-chip")).toHaveAttribute(
        "data-status",
        "paused"
      )
      await restoredRow.getByTestId("goal-control-resume").click()
      await expect(restoredRow.getByTestId("goal-status-chip")).toHaveAttribute(
        "data-status",
        "active"
      )

      // Stop is terminal, so it asks first.
      await restoredRow.getByTestId("goal-control-stop").click()
      const stopConfirm = page.getByTestId("goal-stop-confirm")
      await expect(stopConfirm).toBeVisible()
      await expect(stopConfirm).toContainText(OBJECTIVE)
      await stopConfirm.getByTestId("goal-stop-confirm-action").click()

      await expect(restoredRow).toHaveCount(0)
      await page.getByTestId("goal-console-tab-history").click()
      await expect(page).toHaveURL(/[?&]tab=history/)
      const historyRow = page.getByTestId("goals-history-row").filter({ hasText: OBJECTIVE })
      await expect(historyRow).toHaveCount(1)
      await expect(historyRow.getByTestId("goal-status-chip")).toHaveAttribute(
        "data-status",
        "stopped"
      )
      await expect(historyRow.getByTestId("goal-status-chip")).toContainText("stopped")
    }
  )

  test("@critical a judged chat goal waits for acceptance and retains the verdict after reload", async ({
    page,
  }) => {
    const server = createMockAnthropicServer()
    const objective = "Confirm the release checklist is reviewed"
    const prompt = "Report the remaining checklist items"
    const answer = "Every release item is reviewed"
    const reason = "The review found no outstanding items"
    await server.start()
    try {
      server.setMessagesScenario({
        kind: "canned",
        streamText: answer,
        text: JSON.stringify({ done: true, reason }),
      })
      const { readGoal, send } = await openChatGoal(page, server.baseUrl, objective)
      await send(prompt, answer)

      const judgeCalls = () =>
        server.messagesCalls.filter((call) => {
          const input = JSON.stringify(call.messages.at(-1)?.content ?? "")
          return !call.stream && input.includes(objective) && input.includes(answer)
        })
      await expect.poll(() => judgeCalls().length).toBe(1)
      await expect.poll(readGoal).toMatchObject({
        status: "paused",
        awaitingAcceptance: true,
        awaitingInstruction: false,
        turnsUsed: 1,
      })
      await expect(page.getByRole("log").getByText(reason, { exact: false })).toBeVisible()
      await expect(page.getByRole("log").getByText("Awaiting your acceptance")).toBeVisible()
      await expect(page.getByRole("button", { name: "Send", exact: true }).first()).toBeVisible()
      const status = page.getByRole("status", { name: `Active goal: ${objective}` })
      await expect(status.getByTestId("goal-resume-button")).toHaveCount(0)
      await status.getByRole("button", { name: "Open goal details" }).click()
      const banner = page.getByTestId("goal-acceptance-banner")
      await expect(banner).toContainText("Awaiting your acceptance")
      await expect(banner.getByTestId("goal-acceptance-request-changes")).toBeEnabled()
      await banner.getByTestId("goal-acceptance-accept").click()
      await expect.poll(readGoal).toMatchObject({ status: "completed", awaitingAcceptance: false })
      await expect(status).toHaveCount(0)
      await page.goto("/goals?tab=history", { waitUntil: "domcontentloaded" })
      const history = page.getByTestId("goals-history-row").filter({ hasText: objective })
      await expect(history.getByTestId("goal-status-chip")).toHaveAttribute(
        "data-status",
        "completed"
      )
      await history.getByTestId("goals-history-row-select").click()
      const inspector = page.getByTestId("goal-detail-panel")
      await inspector.getByTestId("goal-tab-activity").click()
      const activity = inspector.getByTestId("goal-activity-list")
      await expect(activity.locator('[data-kind="turn_completed"]')).toContainText(
        /Turn 1 completed \([1-9]\d* tok\)/
      )
      await expect(activity.locator('[data-kind="judge_evaluated"]')).toContainText(
        `done=true — ${reason}`
      )
      await expect(activity.locator('[data-kind="acceptance_requested"]')).toHaveCount(1)
      await expect(activity.locator('[data-kind="acceptance_resolved"]')).toContainText(
        "Result accepted"
      )
      await expect(activity.locator('[data-kind="judge_parse_failed"]')).toHaveCount(0)
      expect((await readGoal())?.tokensUsed).toBeGreaterThan(0)
      expect(judgeCalls()).toHaveLength(1)
      const turns = server.messagesCalls.filter(
        (call) => call.stream && JSON.stringify(call.system ?? "").includes(objective)
      )
      expect(turns).toHaveLength(1)
      expect(JSON.stringify(turns[0].messages.at(-1)?.content ?? "")).toContain(prompt)
    } finally {
      await server.stop()
    }
  })

  test("@critical pausing a stalled judge cancels its request and frees the next chat turn", async ({
    page,
  }) => {
    const server = createMockAnthropicServer()
    const objective = "Confirm the release checklist is reviewed"
    const first = "Initial checklist ready for the delayed review"
    const second = "Updated checklist after resuming"
    await server.start()
    try {
      server.setMessagesScenario({
        kind: "canned",
        streamText: first,
        text: "initial review",
        holdNonStreamContaining: first,
      })
      const { readGoal, send } = await openChatGoal(page, server.baseUrl, objective)
      await send("Prepare an initial checklist", first)
      const reviewsFor = (answer: string) =>
        server.messagesCalls.filter((call) => {
          const content = JSON.stringify(call.messages.at(-1)?.content ?? "")
          return !call.stream && content.includes(objective) && content.includes(answer)
        })
      await expect.poll(() => reviewsFor(first).length).toBe(1)
      const [pending] = reviewsFor(first)
      expect(server.requestInterrupted(pending)).toBe(false)
      await page.getByTestId("goal-pause-button").click()
      await expect.poll(() => server.requestInterrupted(pending), { timeout: 5000 }).toBe(true)
      await expect
        .poll(readGoal)
        .toMatchObject({ status: "paused", turnsUsed: 1, judgeFailureCount: 0 })
      server.setMessagesScenario({
        kind: "canned",
        streamText: second,
        text: JSON.stringify({ done: true, reason: "Revised list reviewed" }),
      })
      await page.getByTestId("goal-resume-button").click()
      await expect.poll(readGoal).toMatchObject({ status: "active", awaitingInstruction: true })
      await send("Revise the original checklist", second)
      await expect.poll(readGoal).toMatchObject({
        status: "paused",
        awaitingAcceptance: true,
        turnsUsed: 2,
        judgeFailureCount: 0,
      })
      expect(reviewsFor(first)).toHaveLength(1)
      expect(reviewsFor(second)).toHaveLength(1)
    } finally {
      await server.stop()
    }
  })
})
