/**
 * Browser E2E: the unified Squad execution chain (ADR-0169).
 *
 * Seeds a Squad and a durable run through the dev bridge, then proves from the
 * UI that:
 *   - a Squad with readiness blockers is visible, editable and NOT startable,
 *     and the card names each blocker with the action that clears it.
 *   - the `/squads` Runs tab is the canonical cockpit: the same row opens the
 *     same detail pane, and `?run=` deep-links share the `/agent-runs` id space.
 *   - a live run offers Pause and Stop (no Abort), Pause flips to Resume, and
 *     the state survives a reload because it is read from the run record.
 *   - a pending Squad review renders its typed decision form instead of the
 *     bare Approve / Deny verbs, and the form is still there after a reload
 *     because the interrupt is a durable row.
 *   - Stop is terminal: the row settles as Cancelled and no verb remains.
 *
 * Every assertion reads what a user sees. Nothing reaches into a store.
 */

import { expect, test, type Page } from "@/tests/e2e/fixtures/test"

import { ensureAppMounted } from "../helpers/db-reset"

declare global {
  interface Window {
    __cogniaSeedSquad?: (draft: { name: string; task: string }) => Promise<string>
    __cogniaSetSettings?: (patch: Record<string, unknown>) => Promise<void>
    __cogniaSeedSquadRun?: (draft: {
      teamId: string
      objective: string
      status?: "running" | "paused" | "needs_input"
      review?: "budget_extension" | "team_recovery"
      seedActiveChild?: boolean
    }) => Promise<{ runId: string; executionRunId: string }>
  }
}

const SQUAD_NAME = "Release evidence squad"
const OBJECTIVE = "Audit the release evidence with the whole squad"

async function bootInto(page: Page, route: `/${string}`): Promise<void> {
  await ensureAppMounted(page, { entry: route, onboarding: "completed" })
  await expect(page).toHaveURL(route)
}

async function seedSquad(page: Page): Promise<string> {
  return page.evaluate(({ name, task }) => window.__cogniaSeedSquad!({ name, task }), {
    name: SQUAD_NAME,
    task: OBJECTIVE,
  })
}

async function seedRun(
  page: Page,
  teamId: string,
  extra: {
    status?: "running" | "paused" | "needs_input"
    review?: "budget_extension"
    seedActiveChild?: boolean
  } = {}
) {
  return page.evaluate(
    ({ teamId, objective, extra }) => window.__cogniaSeedSquadRun!({ teamId, objective, ...extra }),
    { teamId, objective: OBJECTIVE, extra }
  )
}

test.describe("squads — one runtime, one cockpit, one review contract", () => {
  test("legacy links still select the bookmarked Squad after the route migration", async ({
    page,
  }) => {
    await bootInto(page, "/squads")
    const first = await seedSquad(page)
    const secondName = "Second bookmarked squad"
    const second = await page.evaluate(
      (name) => window.__cogniaSeedSquad!({ name, task: "Review" }),
      secondName
    )
    for (const [path, id, name] of [
      ["/agent-teams?id=", first, SQUAD_NAME],
      ["/agent-teams/workspace?teamId=", second, secondName],
    ] as const) {
      await page.goto(path + encodeURIComponent(id), { waitUntil: "domcontentloaded" })
      await expect(page).toHaveURL(
        (url) => url.pathname === "/squads" && url.searchParams.get("id") === id
      )
      await expect(page.getByTestId("squad-fleet-inspector")).toContainText(name)
    }
  })

  test(
    "@critical a blocked Squad is visible and editable but cannot start",
    { annotation: { type: "playground-case", description: "agent-runs.blocked-squad" } },
    async ({ page }) => {
      await bootInto(page, "/squads")
      const teamId = await seedSquad(page)
      await page.goto(`/squads?id=${teamId}`, { waitUntil: "domcontentloaded" })

      const inspector = page.getByTestId("squad-fleet-inspector")
      await expect(inspector).toBeVisible()
      await expect(inspector).toContainText(SQUAD_NAME)

      // The readiness card names the blockers and offers the fix for each.
      const readiness = page.getByTestId("squad-readiness")
      await expect(readiness).toBeVisible()
      await expect(page.getByTestId("squad-readiness-blocked")).toBeVisible()
      const blockers = page.getByTestId("squad-readiness-blockers")
      await expect(blockers).toContainText(/repository/i)
      await expect(blockers).toContainText(/environment/i)

      // Start is disabled, with the first blocker as its reason. Configure stays open.
      await expect(page.getByTestId("start-team")).toBeDisabled()
      await expect(page.getByTestId("squad-fleet-configure")).toBeVisible()
      // Abort is gone from the vocabulary.
      await expect(page.getByRole("button", { name: /abort/i })).toHaveCount(0)
    }
  )

  test(
    "@critical the Runs tab is the cockpit, and a resume on a blocked Squad parks the run",
    { annotation: { type: "playground-case", description: "agent-runs.runs-cockpit" } },
    async ({ page }) => {
      await bootInto(page, "/squads")
      const teamId = await seedSquad(page)
      const { executionRunId } = await seedRun(page, teamId, { status: "paused" })

      await page.goto(`/squads?id=${teamId}&tab=runs`, { waitUntil: "domcontentloaded" })
      const panel = page.getByTestId("agent-runs-panel")
      await expect(panel).toBeVisible()
      // Embedded: the host page owns the header, the panel keeps the filters.
      await expect(page.getByTestId("agent-runs-embedded-controls")).toBeVisible()

      const row = panel.getByRole("list", { name: "Agent Runs" }).getByRole("button", {
        name: new RegExp(OBJECTIVE),
      })
      await expect(row).toBeVisible()
      await row.click()

      // Same id space as /agent-runs?run=.
      await expect(page).toHaveURL(new RegExp(`run=${encodeURIComponent(executionRunId)}`))
      await expect(page.getByRole("heading", { name: OBJECTIVE, level: 2 })).toBeVisible()

      // A paused run offers Resume and Stop. Abort is gone from the vocabulary.
      const resume = panel.getByRole("button", { name: "Resume", exact: true })
      await expect(resume).toBeVisible()
      await expect(panel.getByRole("button", { name: "Stop", exact: true })).toBeVisible()
      await expect(panel.getByRole("button", { name: "Pause", exact: true })).toHaveCount(0)
      await expect(page.getByRole("button", { name: /abort/i })).toHaveCount(0)

      // The Squad has readiness blockers, so the resume does not re-enter: the
      // run is parked and the recovery review asks how to proceed.
      await resume.click()
      const form = page.getByTestId("squad-review-form")
      await expect(form).toBeVisible()
      await expect(form).toHaveAttribute("data-review-kind", "team_recovery")
      await expect(form).toContainText(/missing a binding/i)
      // Nothing to re-queue on a Squad that never dispatched: restart or stop.
      await expect(page.getByLabel("Restart as a new run")).toBeVisible()
      await expect(page.getByLabel("Retry where it ran")).toHaveCount(0)

      // Reload: the parked state and its review come back from the records.
      await page.reload({ waitUntil: "domcontentloaded" })
      await expect(page.getByTestId("squad-review-form")).toBeVisible()

      // The same run, opened from the canonical route, is the same pane.
      await page.goto(`/agent-runs?kind=team&run=${encodeURIComponent(executionRunId)}`, {
        waitUntil: "domcontentloaded",
      })
      await expect(page.getByRole("heading", { name: OBJECTIVE, level: 2 })).toBeVisible()
      await expect(page.getByTestId("squad-review-form")).toBeVisible()

      // Stop is terminal. No verb remains.
      await page.getByRole("button", { name: "Stop", exact: true }).click()
      await expect(page.getByText("Status").locator("..")).toContainText("Cancelled")
      await expect(page.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0)
      await expect(page.getByTestId("squad-review-form")).toHaveCount(0)
      await page.reload({ waitUntil: "domcontentloaded" })
      await expect(page.getByRole("heading", { name: OBJECTIVE, level: 2 })).toBeVisible()
      await expect(page.getByText("Status").locator("..")).toContainText("Cancelled")
      await expect(page.getByTestId("squad-review-form")).toHaveCount(0)
    }
  )

  test("a pending Squad review renders its typed form, and the form survives a reload", async ({
    page,
  }) => {
    await bootInto(page, "/squads")
    const teamId = await seedSquad(page)
    const { executionRunId } = await seedRun(page, teamId, {
      status: "running",
      review: "budget_extension",
    })

    await page.goto(`/agent-runs?kind=team&run=${encodeURIComponent(executionRunId)}`, {
      waitUntil: "domcontentloaded",
    })
    await expect(page.getByRole("heading", { name: OBJECTIVE, level: 2 })).toBeVisible()

    const form = page.getByTestId("squad-review-form")
    await expect(form).toBeVisible()
    await expect(form).toHaveAttribute("data-review-kind", "budget_extension")
    // The bare verbs yield to the typed form.
    await expect(page.getByRole("button", { name: "Approve", exact: true })).toHaveCount(0)
    await expect(page.getByRole("button", { name: "Deny", exact: true })).toHaveCount(0)

    await page.reload({ waitUntil: "domcontentloaded" })
    await expect(page.getByTestId("squad-review-form")).toBeVisible()

    // A non-positive amount cannot be approved. A real one can.
    const amount = page.getByLabel("Extra tokens")
    await amount.fill("0")
    await expect(page.getByRole("button", { name: "Grant extension" })).toBeDisabled()
    await amount.fill("25000")
    await page.getByRole("button", { name: "Grant extension" }).click()

    // The budget decision settles, then the still-unbound Squad reaches its
    // independent readiness gate. This new recovery must not hide approval history.
    await expect(
      page.locator('[data-testid="squad-review-form"][data-review-kind="budget_extension"]')
    ).toHaveCount(0)
    const recovery = page.getByTestId("squad-review-form")
    await expect(recovery).toHaveAttribute("data-review-kind", "team_recovery")
    await expect(recovery).toContainText(/missing a binding/i)
    await page.getByRole("tab", { name: /Approvals/ }).click()
    await expect(page.getByText("Approved", { exact: true }).first()).toBeVisible()
  })

  test(
    "@critical steers a live Squad run honestly: degraded with zero active children, queued when durable receipt holds it",
    { annotation: { type: "playground-case", description: "agent-runs.live-steer" } },
    async ({ page }) => {
      // Seed the runs into the open page. On the next load nothing would be
      // driving them, so the app would park them for recovery.
      await bootInto(page, "/agent-runs?kind=team")
      const teamId = await seedSquad(page)
      const openRun = () =>
        page.getByRole("list", { name: "Agent Runs" }).getByText(OBJECTIVE).first().click()

      // 1. No active child -> degraded refusal preserves typed steer text!
      await seedRun(page, teamId, { status: "running", seedActiveChild: false })
      await openRun()
      const emptyInput = page.getByLabel("Redirect this run without stopping it…")
      await emptyInput.fill("Keep my instruction on refusal")
      await page.getByRole("button", { name: "Steer", exact: true }).click()
      await expect(emptyInput).toHaveValue("Keep my instruction on refusal")
      // The page has other status texts, such as the one about the run's recovery.
      await expect(
        page
          .getByRole("status")
          .filter({ hasText: "The message was not delivered and is still yours to send." })
      ).toBeVisible()
      await page.getByRole("button", { name: "Stop", exact: true }).click()
      await expect(page.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0)

      // 2. Active durable child with no live stream -> durable queued receipt (NOT delivered!)
      await seedRun(page, teamId, { status: "running", seedActiveChild: true })
      await openRun()
      const activeInput = page.getByLabel("Redirect this run without stopping it…")
      await activeInput.fill("Apply at next safe boundary")
      await page.getByRole("button", { name: "Steer", exact: true }).click()
      await expect(activeInput).toHaveValue("")
      await expect(page.getByTestId("run-steer-status")).toContainText(
        "Instruction queued for the next safe boundary."
      )
    }
  )
})
