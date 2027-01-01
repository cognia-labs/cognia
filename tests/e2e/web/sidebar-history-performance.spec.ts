import { writeFileSync } from "node:fs"

import { expect, test } from "@/tests/e2e/fixtures/test"
import { createMockCompanionServer } from "../mobile/mock-v2-server"
import { createOwnerPairPayload } from "../mobile/companion-fixture"
import { buildLocalHostFeatureManifest } from "@/lib/platform/host-feature-manifest"
import { transcriptCapabilitiesV1 } from "@/lib/chat/transcript/source"
import { createEmptyHostStateSession, hostStateDigest } from "@cognia/agent-config-types/host-state"
import { resetCogniaDb, setCogniaSettings, waitForTestGlobals } from "../helpers/db-reset"

// The sidebar has no existing large-history browser workload. Seed only this
// disposable browser context; exercise the real model, Dexie and row renderer.
// The evidence each test writes names its dataset and sample count; it is
// recorded for comparison and gated by virtualization + p95 latency budgets (UI11).

/** What a switch may take at p95 (`SIDEBAR_PERF_BUDGET_MS` overrides it). */
function budgetFromEnv(): number {
  const raw = Number(process.env.SIDEBAR_PERF_BUDGET_MS?.trim() || Number.NaN)
  return Number.isFinite(raw) && raw > 0 ? raw : 2500
}

function p95Of(samples: readonly number[]): number {
  if (samples.length === 0) return Number.POSITIVE_INFINITY
  const sorted = [...samples].sort((a, b) => a - b)
  const position = (sorted.length - 1) * 0.95
  const lower = Math.floor(position)
  const upper = Math.min(lower + 1, sorted.length - 1)
  return sorted[lower]! + (position - lower) * (sorted[upper]! - sorted[lower]!)
}

/** Every row the list has in the DOM, whichever section it is under. */
const MOUNTED_ROWS = '[data-testid="channel-list-virtual-rows"] > li'

test("@critical sidebar preserves natural title order across a large history", async ({ page }) => {
  test.setTimeout(180_000)
  await page.goto("/")
  await resetCogniaDb(page)
  await page.goto("about:blank")
  await page.goto("/")
  await waitForTestGlobals(page, 30_000)
  await setCogniaSettings(page, {
    onboardingProgress: { version: 2, path: "completed", completedAt: "2026-09-07T00:00:00.000Z" },
    conversationSidebar: {
      groupBy: "none",
      sortBy: "title",
      showPreview: false,
      showTimestamps: false,
      metadata: [],
    },
  })
  await page.goto("/")
  await waitForTestGlobals(page, 30_000)
  await expect(
    page.getByRole("button", { name: "New conversation", exact: true }).first()
  ).toBeVisible()
  await page.evaluate(async () => {
    // Go through the app repository: raw IndexedDB writes would bypass the
    // encrypted account database and its live-query notifications.
    for (let start = 0; start < 999; start += 50) {
      await Promise.all(
        Array.from({ length: Math.min(50, 999 - start) }, (_, offset) =>
          window.__cogniaSeedConversation!({ turns: 0, title: `History ${start + offset}` })
        )
      )
    }
    await window.__cogniaSeedConversation!({ turns: 0, title: "History 999" })
  })
  await page.reload()
  await waitForTestGlobals(page, 30_000)
  // Ungrouped, the whole history is one section with no preview cap: past 200
  // rows the list is windowed as it stands.
  const list = page.getByTestId("channel-list-virtual-rows")
  await expect(list).toBeVisible()
  await expect(list.getByRole("button", { name: "History 0", exact: true })).toBeVisible()
  const samples: number[] = []
  for (let sample = 0; sample < 11; sample++) {
    await setCogniaSettings(page, {
      conversationSidebar: {
        groupBy: "none",
        sortBy: "unread",
        showPreview: false,
        showTimestamps: false,
        metadata: [],
      },
    })
    await expect(list.getByRole("button", { name: "History 999", exact: true })).toBeVisible()
    const duration = await page.evaluate(async () => {
      const started = performance.now()
      await window.__cogniaSetSettings!({
        conversationSidebar: {
          groupBy: "none",
          sortBy: "title",
          showPreview: false,
          showTimestamps: false,
          metadata: [],
        },
      })
      await new Promise<void>((resolve) => {
        const check = () => {
          const first = document.querySelector(
            '[data-testid="channel-list-virtual-rows"] li button'
          )
          if (first?.textContent?.trim() === "History 0") requestAnimationFrame(() => resolve())
          else requestAnimationFrame(check)
        }
        requestAnimationFrame(check)
      })
      return performance.now() - started
    })
    if (sample > 0) samples.push(duration)
  }
  const titles = await list.locator("li > button").allTextContents()
  expect(titles.slice(0, 10).map((title) => title.trim())).toEqual(
    Array.from({ length: 10 }, (_, index) => `History ${index}`)
  )
  const p95Ms = p95Of(samples)
  const budgetMs = budgetFromEnv()
  const mountedRows = await list.locator("li").count()
  const evidence = {
    dataset: {
      id: "sidebar-history/local-titles/v1",
      conversations: 1000,
      titles: "History 0..999",
      sort: "unread → title",
    },
    // The first switch warms the list and is discarded.
    sampleCount: samples.length,
    samples,
    p95Ms,
    budgetMs,
    mountedRows,
  }
  if (process.env.SIDEBAR_PERF_OUTPUT) {
    writeFileSync(process.env.SIDEBAR_PERF_OUTPUT, JSON.stringify(evidence, null, 2))
  }
  await test.info().attach("sidebar-history-performance", {
    body: JSON.stringify(evidence, null, 2),
    contentType: "application/json",
  })
  // Regression budgets (audit UI11): virtualization must cap mounted DOM rows
  // and sort/switch p95 must stay within the configured CI ceiling.
  expect(mountedRows).toBeLessThanOrEqual(80)
  expect(samples.length).toBeGreaterThanOrEqual(5)
  expect(p95Ms).toBeLessThanOrEqual(budgetMs)
  // End must materialize the offscreen last row before Enter can select it.
  await list.getByRole("button", { name: "History 0", exact: true }).focus()
  await page.keyboard.press("End")
  await expect(list.getByRole("button", { name: "History 999", exact: true })).toBeVisible()
  await expect(list.locator('li[data-focused="true"]')).toContainText("History 999")
  await expect(list.getByRole("button", { name: "History 999", exact: true })).toBeFocused()
  await page.keyboard.press("Home")
  await expect(list.getByRole("button", { name: "History 0", exact: true })).toBeVisible()
  await expect(list.getByRole("button", { name: "History 0", exact: true })).toBeFocused()
  await page.screenshot({ path: test.info().outputPath("sidebar-keyboard.png") })
})

// The same 1,000 conversations over five sections of 200, none of which is long
// on its own: the list is windowed as a whole, not section by section (sidebar
// audit 08, 22).
test("@critical sidebar keeps a history split over sections windowed", async ({ page }) => {
  test.setTimeout(180_000)
  const FOLDERS = 4
  const PER_SECTION = 200
  await page.goto("/")
  await resetCogniaDb(page)
  await page.goto("about:blank")
  await page.goto("/")
  await waitForTestGlobals(page, 30_000)
  const sidebar = (sortBy: "title" | "unread") => ({
    groupBy: "none" as const,
    sortBy,
    showPreview: false,
    showTimestamps: false,
    metadata: [],
  })
  await setCogniaSettings(page, {
    onboardingProgress: { version: 2, path: "completed", completedAt: "2026-09-07T00:00:00.000Z" },
    conversationSidebar: sidebar("title"),
  })
  await page.goto("/")
  await waitForTestGlobals(page, 30_000)
  await expect(
    page.getByRole("button", { name: "New conversation", exact: true }).first()
  ).toBeVisible()
  // Folders are made through the list's own menu, so they belong to the
  // workspace it shows; the rows are filed as they are seeded.
  const folderIds: string[] = []
  for (let index = 0; index < FOLDERS; index++) {
    await page.getByTestId("channel-list-actions-menu").click()
    await page.getByRole("menuitem", { name: "New folder", exact: true }).click()
    const field = page.getByRole("textbox", { name: "Rename folder" })
    await field.fill(`Section ${index}`)
    await field.press("Enter")
    const header = page.locator('[data-testid^="folder-header-"]', {
      hasText: `Section ${index}`,
    })
    await expect(header).toBeVisible()
    folderIds.push((await header.getAttribute("data-testid"))!.slice("folder-header-".length))
  }
  await page.evaluate(
    async ({ folderIds, perSection }) => {
      const total = (folderIds.length + 1) * perSection
      for (let start = 0; start < total; start += 50) {
        await Promise.all(
          Array.from({ length: Math.min(50, total - start) }, (_, offset) => {
            const row = start + offset
            return window.__cogniaSeedConversation!({
              turns: 0,
              title: `History ${row}`,
              folderId: folderIds[Math.floor(row / perSection)],
            })
          })
        )
      }
    },
    { folderIds, perSection: PER_SECTION }
  )
  await page.reload()
  await waitForTestGlobals(page, 30_000)
  await expect(page.getByRole("button", { name: "History 0", exact: true })).toBeVisible()
  expect(await page.locator(MOUNTED_ROWS).count()).toBeLessThanOrEqual(80)

  const samples: number[] = []
  const firstRow = page.locator(`${MOUNTED_ROWS} button`).first()
  for (let sample = 0; sample < 7; sample++) {
    // Nothing is unread, so this falls back to the newest first.
    await setCogniaSettings(page, { conversationSidebar: sidebar("unread") })
    await expect(firstRow).not.toHaveText("History 0")
    const duration = await page.evaluate(async (settings) => {
      const started = performance.now()
      await window.__cogniaSetSettings!({ conversationSidebar: settings })
      await new Promise<void>((resolve) => {
        const check = () => {
          const first = document.querySelector(
            '[data-testid="channel-list-virtual-rows"] li button'
          )
          if (first?.textContent?.trim() === "History 0") requestAnimationFrame(() => resolve())
          else requestAnimationFrame(check)
        }
        requestAnimationFrame(check)
      })
      return performance.now() - started
    }, sidebar("title"))
    // The first switch warms the list and is discarded.
    if (sample > 0) samples.push(duration)
  }
  const mountedRows = await page.locator(MOUNTED_ROWS).count()
  const evidence = {
    dataset: {
      id: "sidebar-history/local-sections",
      conversations: (FOLDERS + 1) * PER_SECTION,
      sections: FOLDERS + 1,
      sort: "unread → title",
    },
    sampleCount: samples.length,
    samples,
    p95Ms: p95Of(samples),
    budgetMs: budgetFromEnv(),
    mountedRows,
  }
  if (process.env.SIDEBAR_PERF_OUTPUT) {
    writeFileSync(
      `${process.env.SIDEBAR_PERF_OUTPUT}.sections.json`,
      JSON.stringify(evidence, null, 2)
    )
  }
  await test.info().attach("sidebar-sections-performance", {
    body: JSON.stringify(evidence, null, 2),
    contentType: "application/json",
  })
  expect(mountedRows).toBeLessThanOrEqual(80)
  expect(evidence.p95Ms).toBeLessThanOrEqual(evidence.budgetMs)

  // The keyboard goes from the first section's head to the last one's foot.
  await page.getByRole("button", { name: "History 0", exact: true }).focus()
  await page.keyboard.press("End")
  await expect(page.getByRole("button", { name: "History 999", exact: true })).toBeFocused()
  await page.keyboard.press("Home")
  await expect(page.getByRole("button", { name: "History 0", exact: true })).toBeFocused()

  // A click after a scroll opens the row under the pointer, not a neighbour.
  await page.keyboard.press("End")
  await page.getByRole("button", { name: "History 998", exact: true }).click()
  await expect(page.getByRole("button", { name: "History 998", exact: true })).toHaveAttribute(
    "aria-current",
    /.+/
  )
})

test("@critical paired web sidebar receives complete recent-first history over HTTP", async ({
  page,
}) => {
  test.setTimeout(120_000)
  const host = createMockCompanionServer()
  await host.start(0)
  // Keep history in the past: selecting the newest conversation may update
  // its timestamp to now, which must leave it at the head of recent order.
  const historyStartedAt = Date.now() - 60_000
  const rows = Array.from({ length: 1000 }, (_, index) => ({
    id: `remote-sidebar-${999 - index}`,
    title: `Remote history ${999 - index}`,
    kind: "direct",
    createdAt: historyStartedAt + 999 - index,
    updatedAt: historyStartedAt + 999 - index,
  }))
  const responses: { since: number; rows: number; bytes: number }[] = []
  try {
    await page.routeWebSocket(/\/ws\/events(?:\?|$)/, (socket) => {
      socket.onMessage((raw) => {
        const frame = JSON.parse(String(raw)) as { type?: string; channels?: string[] }
        if (frame.type === "subscribe") {
          socket.send(JSON.stringify({ type: "subscribed", channels: frame.channels ?? [] }))
          socket.send(JSON.stringify({ type: "stream_ready", cursor: 0 }))
        }
      })
    })
    await page.route(`${host.baseUrl}/api/_rpc/host_state_status`, (route) =>
      route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          hostId: "sidebar-host",
          hostGeneration: 1,
          hostSeq: 0,
          leaseExpiresAt: Date.now() + 60_000,
          pendingDispatch: 0,
          pendingBroadcast: 0,
          recovery: "ready",
        }),
      })
    )
    await page.route(`${host.baseUrl}/api/_rpc/host_state_snapshot`, (route) => {
      const { channel } = route.request().postDataJSON() as { channel: string }
      const sessionId = channel.split("/sessions/")[1]
      const state = sessionId
        ? createEmptyHostStateSession(channel, decodeURIComponent(sessionId))
        : ({ kind: "session-index", channel, revision: 0, sessions: [] } as const)
      return route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          channel,
          hostId: "sidebar-host",
          hostGeneration: 1,
          cutHostSeq: 0,
          revision: 0,
          state,
          digest: hostStateDigest(state),
        }),
      })
    })
    await page.route(`${host.baseUrl}/api/_rpc/host_feature_manifest`, (route) =>
      route.fulfill({
        contentType: "application/json",
        body: JSON.stringify(buildLocalHostFeatureManifest({ platform: "tauri" })),
      })
    )
    for (const command of ["transcript_capabilities", "session_timeline"]) {
      await page.route(`${host.baseUrl}/api/_rpc/${command}`, (route) =>
        route.fulfill({
          contentType: "application/json",
          body: JSON.stringify(
            command === "transcript_capabilities"
              ? transcriptCapabilitiesV1()
              : { items: [], revision: 0, hasMore: false }
          ),
        })
      )
    }
    await page.route(`${host.baseUrl}/api/_rpc/sync_pull`, async (route) => {
      // Keep the real HTTP authentication/DPoP exchange, replacing only the
      // host's data response. Browser transport and sync application are real.
      const authenticated = await route.fetch()
      // This mock authenticates every RPC, then rejects data-plane methods
      // absent from its command catalog. A captured call proves DPoP passed.
      expect(authenticated.status()).toBe(404)
      expect(host.rpcCalls.some((call) => call.command === "sync_pull")).toBe(true)
      const body = route.request().postDataJSON() as { table: string; since: number }
      const deltaRows =
        body.table === "sessions" ? rows.filter((row) => row.updatedAt > body.since) : []
      const payload = JSON.stringify({
        rows: deltaRows,
        deleted_ids: [],
        next_since: body.table === "sessions" ? rows[0].updatedAt : body.since,
      })
      if (body.table === "sessions") {
        responses.push({
          since: body.since,
          rows: deltaRows.length,
          bytes: Buffer.byteLength(payload),
        })
      }
      await route.fulfill({ response: authenticated, status: 200, body: payload })
    })
    await page.goto("/")
    await resetCogniaDb(page)
    await page.goto("about:blank")
    await page.goto("/")
    await waitForTestGlobals(page, 30_000)
    await setCogniaSettings(page, {
      onboardingProgress: {
        version: 2,
        path: "completed",
        completedAt: "2026-09-07T00:00:00.000Z",
      },
    })
    await page.goto("/")
    await waitForTestGlobals(page, 30_000)
    await expect(
      page.getByRole("button", { name: "New conversation", exact: true }).first()
    ).toBeVisible()
    await page.evaluate(
      async (payload) => window.__cogniaE2ECompanion!.pair(payload),
      createOwnerPairPayload(host.baseUrl)
    )
    await setCogniaSettings(page, {
      onboardingProgress: {
        version: 2,
        path: "completed",
        completedAt: "2026-09-07T00:00:00.000Z",
      },
      conversationSidebar: {
        // The scope tree: its preview of the direct conversations names how
        // many there are, and opens onto the whole history.
        groupBy: "team",
        sortBy: "recent",
        showTimestamps: false,
        metadata: [],
      },
    })
    await page.goto("/")
    await expect(
      page.getByRole("button", { name: "Remote history 999", exact: true })
    ).toBeVisible()
    await expect
      .poll(() => responses.reduce((sum, response) => sum + response.rows, 0))
      .toBeGreaterThanOrEqual(1000)
    // Receipt precedes the deliberately yielded 200-row apply slices. "Show
    // all" counts its whole group, so it reaching 1000 — not first paint — is
    // the proof every row landed.
    await expect(page.getByTestId("sidebar-scope-more-chats")).toContainText("1000")
    // The rail previews the newest few rows; "Show all" renders the whole
    // history, windowed past 200 rows. Order and reach are read through it
    // rather than by counting DOM rows a windowed list never all mounts.
    await page.getByTestId("sidebar-scope-more-chats").click()
    const list = page.getByTestId("channel-list-virtual-rows")
    await expect(list).toBeVisible()
    const remoteTitles = async () =>
      (await list.locator("li button").allTextContents())
        .map((title) => title.trim())
        .filter((title) => /^Remote history \d+$/.test(title))
    await expect
      .poll(async () => (await remoteTitles()).slice(0, 10))
      .toEqual(Array.from({ length: 10 }, (_, index) => `Remote history ${999 - index}`))
    // The oldest row is reachable, and it is last: End materializes the
    // offscreen tail and lands on it.
    await list.getByRole("button", { name: "Remote history 999", exact: true }).focus()
    await page.keyboard.press("End")
    await expect(list.getByRole("button", { name: "Remote history 0", exact: true })).toBeFocused()
    expect((await remoteTitles()).at(-1)).toBe("Remote history 0")
    const evidence = {
      dataset: {
        id: "sidebar-history/paired-http/v1",
        conversations: rows.length,
        titles: "Remote history 0..999",
      },
      sampleCount: responses.length,
      responses,
    }
    if (process.env.SIDEBAR_PERF_OUTPUT) {
      writeFileSync(
        `${process.env.SIDEBAR_PERF_OUTPUT}.http.json`,
        JSON.stringify(evidence, null, 2)
      )
    }
    await page.screenshot({ path: test.info().outputPath("sidebar-paired-http.png") })
    await test.info().attach("paired-sidebar-http", {
      body: JSON.stringify(evidence, null, 2),
      contentType: "application/json",
    })
  } finally {
    await page.goto("about:blank")
    await page.unrouteAll({ behavior: "wait" })
    await host.stop()
  }
})
