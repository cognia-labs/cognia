/**
 * Playwright helper: seed canonical workflow fixtures via the dev-only
 * `window.__cogniaSeedWorkflow` bridge. Returns the seeded workflow's id so
 * the caller can navigate to `/workflows/editor?id=${id}` directly.
 *
 * The full set of seed kinds lives in `lib/dev/workflow-fixtures.ts` — one
 * fixture per node family so per-family E2E specs can `seedAndOpenWorkflow`
 * without rebuilding the graph in spec code.
 */

import { expect, type Page } from "@playwright/test"
import { bootstrapStandaloneMobile, waitForTestGlobals } from "./db-reset"
import type { SeededWorkflowKind } from "@/lib/dev/workflow-fixtures"

export type { SeededWorkflowKind }

declare global {
  interface Window {
    __cogniaSeedWorkflow?: (
      kind: SeededWorkflowKind,
      params?: Record<string, unknown>
    ) => Promise<string>
    __cogniaSeedCharacter?: (draft: {
      name: string
      role?: string
      systemPrompt?: string
    }) => Promise<string>
    __cogniaSeedTeam?: (draft: { name: string; description?: string }) => Promise<string>
    __cogniaSeedSkill?: (draft: {
      name: string
      trigger?: string
      body?: string
    }) => Promise<string>
    __cogniaSeedConnectorDraft?: (draft: {
      adapterId: string
      conversationKey: string
      content: string
    }) => Promise<string>
    __cogniaSeedRun?: (
      workflowId: string,
      status?: "succeeded" | "failed" | "running",
      completedStepIds?: string[]
    ) => Promise<string>
    __cogniaSetMockBaseUrls?: (urls: {
      anthropic?: string
      github?: string
      lark?: string
      vectorDb?: string
    }) => Promise<void>
  }
}

/** `params` replaces params of the fixture's only action, e.g. a mock's address. */
export async function seedWorkflow(
  page: Page,
  kind: SeededWorkflowKind,
  params?: Record<string, unknown>
): Promise<string> {
  await waitForTestGlobals(page)
  const id = await page.evaluate(
    (fixture) => {
      if (typeof window.__cogniaSeedWorkflow !== "function") {
        throw new Error("window.__cogniaSeedWorkflow is not wired")
      }
      return window.__cogniaSeedWorkflow(fixture.kind, fixture.params)
    },
    { kind, params }
  )
  expect(id, `seedWorkflow(${kind}) returned a workflow id`).toBeTruthy()
  return id
}

/** Seed a bespoke graph for which no fixture kind exists. */
export async function seedRawWorkflow(
  page: Page,
  draft: { name: string; nodes: unknown[]; edges: unknown[] }
): Promise<string> {
  await waitForTestGlobals(page)
  return page.evaluate((graph) => window.__cogniaSeedRawWorkflow!(graph), draft)
}

/**
 * Convenience: navigate directly to the seeded workflow's editor route.
 * Returns the seeded id so assertions can match against it.
 */
export async function seedAndOpenWorkflow(
  page: Page,
  kind: SeededWorkflowKind,
  params?: Record<string, unknown>
): Promise<string> {
  const id = await seedWorkflow(page, kind, params)
  await page.goto(`/workflows/editor?id=${id}`, { waitUntil: "domcontentloaded" })
  return id
}

/** Prepare a seeded workflow for a single pointer gesture on its mobile row. */
export async function seedAndOpenMobileWorkflowRow(page: Page) {
  await bootstrapStandaloneMobile(page)
  const wfId = await seedWorkflow(page, "manual-ai")
  await page.goto("/workflows")
  await waitForTestGlobals(page, 30_000, true)

  const row = page.getByTestId(`workflow-row-${wfId}`)
  await expect(row).toBeVisible({ timeout: 15_000 })
  // The list item animates in around the row. A raw pointer stream needs
  // the final position and an unobstructed hit target before pressing.
  const item = page.getByTestId("mobile-workflow-list").getByRole("listitem").filter({ has: row })
  await expect(item).toHaveCSS("opacity", "1")
  await row.click({ trial: true })
  return { wfId, row }
}

export async function seedCharacter(
  page: Page,
  draft: { name: string; role?: string; systemPrompt?: string }
): Promise<string> {
  await waitForTestGlobals(page)
  return page.evaluate(async (d) => (window as Window).__cogniaSeedCharacter!(d), draft)
}

export async function seedTeam(
  page: Page,
  draft: { name: string; description?: string }
): Promise<string> {
  await waitForTestGlobals(page)
  return page.evaluate(async (d) => (window as Window).__cogniaSeedTeam!(d), draft)
}

export async function seedSkill(
  page: Page,
  draft: { name: string; trigger?: string; body?: string }
): Promise<string> {
  await waitForTestGlobals(page)
  return page.evaluate(async (d) => (window as Window).__cogniaSeedSkill!(d), draft)
}

export async function seedConnectorDraft(
  page: Page,
  draft: { adapterId: string; conversationKey: string; content: string }
): Promise<string> {
  await waitForTestGlobals(page)
  return page.evaluate(async (d) => (window as Window).__cogniaSeedConnectorDraft!(d), draft)
}

export async function seedRun(
  page: Page,
  workflowId: string,
  status: "succeeded" | "failed" | "running" = "succeeded",
  completedStepIds: string[] = []
): Promise<string> {
  await waitForTestGlobals(page)
  return page.evaluate(
    async ({ id, st, steps }) => (window as Window).__cogniaSeedRun!(id, st, steps),
    { id: workflowId, st: status, steps: completedStepIds }
  )
}

/**
 * Configure the runtime-side mock base URLs read by the GitHub client and the
 * Anthropic sign-in. An `ai.*` node does not read them: give the node itself the
 * mock's address through `seedAndOpenWorkflow(page, kind, { baseURL })`.
 */
export async function configureMockBaseUrls(
  page: Page,
  urls: { anthropic?: string; github?: string; lark?: string; vectorDb?: string }
): Promise<void> {
  await waitForTestGlobals(page)
  await page.evaluate(async (u) => (window as Window).__cogniaSetMockBaseUrls!(u), urls)
}
