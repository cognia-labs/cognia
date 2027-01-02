import { expect, type Page } from "@playwright/test"
import type { MessagesScenario } from "../mocks/anthropic/server"
import { waitForTestGlobals } from "./db-reset"
import { reloadIntoConversation } from "./reopen-conversation"

export async function exerciseOnboardingHandoff(
  page: Page,
  setScenario: (scenario: MessagesScenario) => void | Promise<void>
) {
  const prompt = "Summarize a web page for me."
  const clarification = "Which page would you like me to summarize?"
  await setScenario({ kind: "canned", text: clarification })
  await expect(page.getByTestId("onboarding-first-run")).toBeVisible({ timeout: 15_000 })
  await page.getByTestId("onboarding-card-summarize-web").click()
  await expect(page).not.toHaveURL(/\/onboarding/)
  await expect(page.getByText(clarification, { exact: true })).toBeVisible()
  await expect(page.getByTestId("onboarding-finish-bar")).toHaveCount(0)

  // The handoff consumes ?session. A cold launch needs the saved conversation's link.
  const sessionId = await reloadIntoConversation(page, clarification)
  await waitForTestGlobals(page, 30_000, true)
  await expect(page.getByText(clarification, { exact: true })).toBeVisible()
  const transcript = () =>
    page.evaluate(async (id) => {
      const rows = (await window.__cogniaReadMessages!()).filter((row) => row.sessionId === id)
      const runs = (await window.__cogniaReadExecutionRuns!(id)).filter(
        (row) => row.kind === "agent-turn"
      )
      return {
        prompts: rows
          .filter((row) => row.role === "user")
          .map((row) => row.text)
          .sort(),
        replies: rows
          .filter((row) => row.role === "assistant")
          .map((row) => row.text)
          .sort(),
        statuses: runs.map((row) => row.status),
      }
    }, sessionId)
  await expect
    .poll(transcript)
    .toEqual({ prompts: [prompt], replies: [clarification], statuses: ["completed"] })

  // A text-only response lacks the web tool receipt needed to complete setup.
  const followup = "Summarize the local example"
  const answer = "No web tool receipt."
  await setScenario({ kind: "canned", text: answer })
  const composer = page.getByRole("textbox", { name: /message/i }).first()
  await composer.fill(followup)
  await composer.press("Enter")
  await expect(page.getByText(answer, { exact: true })).toBeVisible()
  await expect.poll(transcript).toEqual({
    prompts: [prompt, followup].sort(),
    replies: [clarification, answer].sort(),
    statuses: ["completed", "completed"],
  })
  const retry = page.getByTestId("onboarding-finish-bar-cta")
  await expect(retry).toHaveAttribute("data-gap", "task-failed")
  await retry.click()
  await expect(page).toHaveURL(/\/onboarding/)
  await expect(page.getByTestId("onboarding-first-run")).toBeVisible()
}
