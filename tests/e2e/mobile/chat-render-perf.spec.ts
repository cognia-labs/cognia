/**
 * Benchmark: chat render cost for image- and chart-heavy conversations.
 *
 * Opt-in only — `CHAT_PERF_BENCH=1` (see below). It is deliberately NOT a CI
 * gate: it measures wall-clock and heap, both of which move with the machine,
 * and this repo's E2E suite is already flake-sensitive. Its job is to produce
 * a comparable JSON snapshot before and after a rendering change.
 *
 *   CHAT_PERF_BENCH=1 pnpm test:e2e -- --project=mobile-pixel-7 chat-render-perf
 *   CHAT_PERF_BENCH=1 CHAT_PERF_TIER=robust pnpm test:e2e -- --project=mobile-pixel-7 chat-render-perf
 *
 * The default exercises the mobile shell with Capacitor boundaries mocked.
 * CHAT_PERF_SHELL=web instead exercises the desktop web shell without native
 * mocks. Keep shell and viewport identical for before/after comparisons.
 *
 * What it records, and why each one:
 *   - `dataset`         the fixture version, tier and sizes, and `trigger`
 *                       how the run was started (local, CI event, gated), so a
 *                       result names what it measured.
 *   - `workload`        what the seeded conversation actually carries (text,
 *                       code and image bytes, code blocks, charts, table rows,
 *                       tool calls; `measurePerfWorkload`). A named tier fails
 *                       a run whose workload fell below its own: an override
 *                       that shrinks the work must not pass the same bar.
 *                       `CHAT_PERF_TIER=custom` takes every size from the
 *                       environment and has no minimum and no bar.
 *   - `jsHeapUsedBytes` the headline number. Chat images are base64 `data:`
 *                       URLs inlined into `messages.parts`, so the same bytes
 *                       live in the Dexie row, the Zustand store and the DOM
 *                       attribute at once — virtualization unmounts the DOM
 *                       but cannot reclaim the strings.
 *   - `longTasks`       main-thread blocks >50ms during load and scroll: the
 *                       thing a user feels as jank. `{ supported: false }`
 *                       where the engine has no long-task entries, never 0.
 *   - `reactCommitMs`   `workflow-ai:react:chat:list` measures emitted by
 *                       `<PerfBoundary>`. Present against `pnpm dev`; absent
 *                       against a production static export, where PerfBoundary
 *                       returns children directly — recorded as null, not
 *                       asserted on.
 *   - `scroll`          worst and median frame gap over a scripted sweep.
 *
 * A second test (`@perf streaming and typing`) opens the same conversation and
 * then plays one long reply into the live store at one commit per frame
 * (`__cogniaStreamReply`), overlapping 50 keystrokes in the Composer. It
 * records frame gaps, long tasks and layout shift while streaming, the
 * transcript's DOM size, key-to-frame latency and React commits per frame
 * (`chat:list`, `chat:message`, `chat:composer`; dev server only). Set the
 * reply length with CHAT_PERF_STREAM_CHARS (default 20000).
 */

import { mkdirSync, writeFileSync } from "node:fs"
import { dirname, resolve } from "node:path"

import { expect, test, type Page } from "@/tests/e2e/fixtures/test"
import {
  CHAT_PERF_FIXTURE_VERSION,
  resolveChatPerfTier,
  workloadShortfall,
  type ChatPerfTier,
  type PerfWorkload,
  type ResolvedChatPerfTier,
} from "@/lib/dev/chat-perf-fixtures"
import { bootstrapCogniaMobile, waitForPluginRuntimeReady } from "../helpers/db-reset"
import { injectCapacitor } from "../helpers/inject-capacitor"

/** The message list's scroll container. */
const LOG = '[role="log"]'

const TIER = resolveChatPerfTier(process.env)

/** How this run was started, recorded with its result. */
const TRIGGER = {
  ci: Boolean(process.env.CI),
  event: process.env.GITHUB_EVENT_NAME ?? null,
  gated: process.env.CHAT_PERF_GATE === "1",
}

/** Which dataset a result measured: change any of these and it no longer compares. */
function datasetOf(tier: ResolvedChatPerfTier) {
  return { fixtureVersion: CHAT_PERF_FIXTURE_VERSION, tier: tier.name, config: tier.config }
}

/** Long tasks as recorded, or why there are none to read. */
type LongTaskSummary =
  | { supported: true; count: number; totalMs: number; worstMs: number }
  | { supported: false }

function summarizeLongTasks(durations: number[] | null): LongTaskSummary {
  if (durations === null) return { supported: false }
  return {
    supported: true,
    count: durations.length,
    totalMs: Math.round(durations.reduce((sum, d) => sum + d, 0)),
    worstMs: Math.round(Math.max(0, ...durations)),
  }
}

declare global {
  interface Window {
    __chatPerfCommits?: {
      read: (id: string) => { count: number; totalMs: number } | null
      reset: () => void
    }
    /** Long-task durations since the document loaded; `null` where unsupported. */
    __chatPerfLongTasks?: number[] | null
    /** Cumulative layout-shift score since the observer started; `null` where unsupported. */
    __chatPerfLayoutShift?: number | null
  }
}

/**
 * Install the long-task observer before any app code runs. `longtask` is
 * Chromium-only: elsewhere the list stays `null`, which the snapshot reports
 * as unsupported. An empty list would read as a jank-free run (audit F16).
 */
async function observeLongTasks(page: Page): Promise<void> {
  await page.addInitScript(() => {
    window.__chatPerfLongTasks = null
    if (!PerformanceObserver.supportedEntryTypes?.includes("longtask")) return
    const durations: number[] = []
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) durations.push(entry.duration)
    }).observe({ type: "longtask" })
    window.__chatPerfLongTasks = durations
  })
}

async function readLongTasks(page: Page): Promise<number[] | null> {
  return page.evaluate(() => window.__chatPerfLongTasks ?? null)
}

/** Cumulative layout shift, collected like long tasks. Chromium-only; `null` elsewhere. */
async function observeLayoutShift(page: Page): Promise<void> {
  await page.addInitScript(() => {
    window.__chatPerfLayoutShift = null
    if (!PerformanceObserver.supportedEntryTypes?.includes("layout-shift")) return
    window.__chatPerfLayoutShift = 0
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries() as Array<PerformanceEntry & { value: number }>) {
        window.__chatPerfLayoutShift! += entry.value
      }
    }).observe({ type: "layout-shift", buffered: false })
  })
}

/** The User Timing history rotates. Count every commit, including queued records at a phase boundary. */
async function observeReactCommits(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const prefix = "workflow-ai:react:"
    const totals = new Map<string, { count: number; totalMs: number }>()
    const ingest = (entries: PerformanceEntry[]) => {
      for (const entry of entries) {
        if (!entry.name.startsWith(prefix)) continue
        const id = entry.name.slice(prefix.length)
        const total = totals.get(id) ?? { count: 0, totalMs: 0 }
        total.count++
        total.totalMs += entry.duration
        totals.set(id, total)
      }
    }
    const observer = new PerformanceObserver((list) => ingest(list.getEntries()))
    observer.observe({ entryTypes: ["measure"] })
    window.__chatPerfCommits = {
      read(id) {
        ingest(observer.takeRecords())
        const total = totals.get(id)
        return total ? { count: total.count, totalMs: Math.round(total.totalMs) } : null
      },
      reset() {
        observer.takeRecords()
        totals.clear()
      },
    }
  })
}

async function readBoundaryCommits(
  page: Page,
  ids: string[]
): Promise<Record<string, { count: number; totalMs: number } | null>> {
  return page.evaluate((boundaryIds) => {
    const out: Record<string, { count: number; totalMs: number } | null> = {}
    for (const id of boundaryIds) out[id] = window.__chatPerfCommits!.read(id)
    return out
  }, ids)
}

/** JS heap in bytes via CDP. Chromium-only; null elsewhere. */
async function readJsHeap(page: Page): Promise<number | null> {
  try {
    const cdp = await page.context().newCDPSession(page)
    await cdp.send("Performance.enable")
    const { metrics } = await cdp.send("Performance.getMetrics")
    await cdp.detach()
    return metrics.find((m) => m.name === "JSHeapUsedSize")?.value ?? null
  } catch {
    return null
  }
}

interface ScrollMeasurement {
  worstFrameMs: number
  medianFrameMs: number
  samples: number
  /** Screens actually traversed before hitting the bottom. */
  screens: number
  /**
   * How much the reported scroll height moved while sweeping. This is the
   * virtualizer's estimate being corrected by real measurements: every row
   * whose estimate was wrong shifts the total, and the shift is what a user
   * feels as the content lurching under the cursor. Lower is better, and it is
   * the metric the row-height estimator moves.
   */
  scrollHeightDriftPx: number
}

/**
 * Sweep the list one screen at a time, sampling the gap between animation
 * frames.
 *
 * Stepping by a fixed *pixel* distance rather than a fixed fraction of the
 * range is what makes runs comparable: improving the row-height estimator
 * changes the virtual total, so a fraction-based sweep would silently cover
 * more content per step and report the extra work as a regression.
 */
async function measureScroll(
  page: Page,
  maxScreens: number,
  messageIds: string[]
): Promise<ScrollMeasurement> {
  return page.evaluate(
    async ({ selector, maxScreens, messageIds }) => {
      const el = document.querySelector(selector) as HTMLElement | null
      if (!el) {
        return {
          worstFrameMs: -1,
          medianFrameMs: -1,
          samples: 0,
          screens: 0,
          scrollHeightDriftPx: -1,
        }
      }
      const gaps: number[] = []
      let last = performance.now()
      let minHeight = el.scrollHeight
      let maxHeight = el.scrollHeight
      let screens = 0
      const messageOrder = new Map(messageIds.map((id, index) => [id, index]))

      const step = Math.max(1, el.clientHeight)
      for (let i = 0; i <= maxScreens; i++) {
        const target = step * i
        if (target > el.scrollHeight - el.clientHeight) break
        el.scrollTop = target
        screens = i
        // Two frames per step: the first commits the scroll, the second
        // catches the work it scheduled (measure passes, image decode).
        for (let frame = 0; frame < 2; frame++) {
          await new Promise<void>((done) =>
            requestAnimationFrame(() => {
              const now = performance.now()
              gaps.push(now - last)
              last = now
              minHeight = Math.min(minHeight, el.scrollHeight)
              maxHeight = Math.max(maxHeight, el.scrollHeight)
              done()
            })
          )
        }
        const rows = [...el.querySelectorAll<HTMLElement>("[data-msg-id]")]
        const indices = rows.map((row) => messageOrder.get(row.dataset.msgId!))
        if (
          indices.length === 0 ||
          indices.some(
            (index, position) =>
              index === undefined || (position > 0 && index <= indices[position - 1]!)
          )
        ) {
          throw new Error(`Missing, duplicate, or out-of-order messages at screen ${i}`)
        }
      }

      const sorted = [...gaps].sort((a, b) => a - b)
      return {
        worstFrameMs: Math.round(sorted[sorted.length - 1] ?? 0),
        medianFrameMs: Math.round(sorted[Math.floor(sorted.length / 2)] ?? 0),
        samples: gaps.length,
        screens,
        scrollHeightDriftPx: Math.round(maxHeight - minHeight),
      }
    },
    { selector: LOG, maxScreens, messageIds }
  )
}

/**
 * Boot the shell, seed the tier's conversation and open it. Returns once the
 * first transcript row is visible.
 */
async function openSeededConversation(
  page: Page,
  tier: ChatPerfTier
): Promise<{
  seeded: { sessionId: string; messageIds: string[]; workload: PerfWorkload }
  seedMs: number
  openMs: number
}> {
  if (process.env.CHAT_PERF_SHELL !== "web") {
    await injectCapacitor(page, { platform: "android", persistSecureStorage: true })
  }
  await page.goto("/")
  await bootstrapCogniaMobile(page, "standalone", {
    onboardingProgress: {
      version: 2,
      path: "completed",
      completedAt: "2026-09-07T00:00:00.000Z",
    },
  })
  // Plugin startup is demand-driven. Open its real route so schema setup is
  // complete before seeding; waiting on the chat page alone can wait forever.
  await page.goto("/plugins", { waitUntil: "domcontentloaded" })
  await waitForPluginRuntimeReady(page, 60_000)

  await page.waitForFunction(() => typeof window.__cogniaSeedConversation === "function", null, {
    timeout: 60_000,
  })

  const seedStart = Date.now()
  const seeded = await page.evaluate(async ({ turns, ...media }) => {
    try {
      return await window.__cogniaSeedConversation!({ turns, media })
    } catch (error) {
      const cause = error as { name?: string; message?: string }
      throw new Error(`Conversation fixture failed: ${cause.name}: ${cause.message}`)
    }
  }, tier)
  const seedMs = Date.now() - seedStart

  const openStart = Date.now()
  await page.goto(`/?session=${seeded.sessionId}&message=seed-u-0`, {
    waitUntil: "domcontentloaded",
  })
  await expect(page.locator(LOG)).toBeVisible({ timeout: 120_000 })
  // The list is up; wait for a row so "opened" means "showed content".
  await expect(page.locator(`${LOG} [data-msg-id]`).first()).toBeVisible({
    timeout: 120_000,
  })
  const openMs = Date.now() - openStart
  return { seeded, seedMs, openMs }
}

/**
 * Fail a named tier's run whose seeded workload is smaller than the tier's own.
 * Called after the result is written, so a refused run still shows its numbers.
 */
function expectTierWorkload(workload: PerfWorkload): void {
  if (!TIER.minimum) return
  expect(
    workloadShortfall(workload, TIER.minimum),
    `${TIER.name} tier seeded less than its own workload; use CHAT_PERF_TIER=custom for smaller runs`
  ).toEqual([])
}

test.describe("chat render performance", () => {
  test.skip(
    process.env.CHAT_PERF_BENCH !== "1",
    "Benchmark — set CHAT_PERF_BENCH=1 to run. The scheduled job enables it."
  )
  test.describe.configure({ mode: "serial" })

  test(`@perf image- and chart-heavy conversation (${TIER.name} tier)`, async ({
    page,
  }, testInfo) => {
    // Seeding alone encodes `images` full-noise frames in page context.
    test.setTimeout(600_000)

    await observeLongTasks(page)
    await observeReactCommits(page)
    const { seeded, seedMs, openMs } = await openSeededConversation(page, TIER.config)

    // 40 screens: enough to traverse the perf tier end to end and to get well
    // into the robustness tier, at a fixed cost per step.
    const scroll = await measureScroll(page, 40, seeded.messageIds)
    const snapshot = {
      build: await page.locator('meta[name="cognia-build"]').getAttribute("content"),
      dataset: datasetOf(TIER),
      trigger: TRIGGER,
      project: testInfo.project.name,
      shell: process.env.CHAT_PERF_SHELL === "web" ? "web" : "capacitor-mock",
      repeat: testInfo.repeatEachIndex,
      workload: seeded.workload,
      minimumWorkload: TIER.minimum,
      seedMs,
      openMs,
      jsHeapUsedBytes: await readJsHeap(page),
      reactCommits: (await readBoundaryCommits(page, ["chat:list"]))["chat:list"],
      longTasks: summarizeLongTasks(await readLongTasks(page)),
      scroll,
    }

    const out = resolve(
      process.cwd(),
      `test-results/chat-render-perf-${TIER.name}-${testInfo.project.name}-${testInfo.repeatEachIndex}.json`
    )
    mkdirSync(dirname(out), { recursive: true })
    writeFileSync(out, JSON.stringify(snapshot, null, 2))
    await testInfo.attach("chat-render-perf", {
      body: JSON.stringify(snapshot, null, 2),
      contentType: "application/json",
    })
    // The snapshot IS this test's output — printing it makes a run readable
    // without opening the JSON file.
    console.log("[chat-render-perf]", JSON.stringify(snapshot))

    // The only unconditional assertions are the workload and robustness
    // invariants — timings are reported, never gated by default, because they
    // move with the machine.
    expectTierWorkload(seeded.workload)
    expect(seeded.workload.messages).toBeGreaterThan(0)
    expect(scroll.samples).toBeGreaterThan(0)
    // Survived the sweep: the list is still mounted and still has rows.
    await expect(page.locator(`${LOG} [data-msg-id]`).first()).toBeVisible()
    // Check both ends through the real deep-link path after recording timings.
    // This also exercises virtualizer remeasurement across fresh navigations.
    for (const messageId of [seeded.messageIds.at(-1)!, seeded.messageIds[0]]) {
      await page.goto(`/?session=${seeded.sessionId}&message=${messageId}`)
      await expect(page.locator(`${LOG} [data-msg-id="${messageId}"]`)).toBeInViewport({
        timeout: 30_000,
      })
    }
    const screenshotPath = testInfo.outputPath("conversation.png")
    await page.screenshot({ path: screenshotPath })
    await testInfo.attach("conversation-web", {
      path: screenshotPath,
      contentType: "image/png",
    })

    // ADR-0127 §5 bars — opt-in (`CHAT_PERF_GATE=1`) so a laptop can gate a
    // local run without turning CI-machine variance into red builds.
    if (TRIGGER.gated) {
      const bar = ADR0127_BARS[TIER.name]
      if (bar) {
        if (bar.openMs !== undefined) expect(openMs).toBeLessThan(bar.openMs)
        if (bar.longTaskTotalMs !== undefined || bar.longTaskWorstMs !== undefined) {
          // A bar this engine cannot measure fails rather than passing on 0.
          const longTasks = snapshot.longTasks
          expect(longTasks.supported, "this engine reports no long tasks").toBe(true)
          if (longTasks.supported && bar.longTaskTotalMs !== undefined) {
            expect(longTasks.totalMs).toBeLessThan(bar.longTaskTotalMs)
          }
          if (longTasks.supported && bar.longTaskWorstMs !== undefined) {
            expect(longTasks.worstMs).toBeLessThan(bar.longTaskWorstMs)
          }
        }
      }
    }
  })

  test(`@perf streaming and typing (${TIER.name} tier)`, async ({ page }, testInfo) => {
    const streamChars = Number(process.env.CHAT_PERF_STREAM_CHARS ?? 20_000)
    test.setTimeout(900_000)

    await observeLongTasks(page)
    await observeReactCommits(page)
    await observeLayoutShift(page)
    const { seeded, openMs } = await openSeededConversation(page, TIER.config)
    // Provisioning and seeding already loaded the catalog. Keep the account
    // and IndexedDB, but bypass this target's HTTP cache for the timed boot.
    const bypassCache = process.env.PLAYWRIGHT_PERF_CACHE === "1"
    const network = bypassCache ? await page.context().newCDPSession(page) : null
    await network?.send("Network.setCacheDisabled", { cacheDisabled: true })
    // Open at the tail, where a reply streams in.
    await page.goto(`/?session=${seeded.sessionId}`, { waitUntil: "domcontentloaded" })
    await expect(
      page.locator(`${LOG} [data-msg-id="${seeded.messageIds.at(-1)}"]`)
    ).toBeVisible({ timeout: 120_000 })
    await page.waitForFunction(() => typeof window.__cogniaStreamReply === "function")

    const composer = page.getByRole("textbox", { name: /message/i }).first()
    await composer.click()
    const boot = await page.evaluate((bypassHttpCache) => ({
      bypassHttpCache,
      build: document.querySelector<HTMLMetaElement>('meta[name="cognia-build"]')?.content,
      editableMs: performance.now(),
      composerReadyMs: performance.getEntriesByName("workflow-ai:app:composer-ready").at(-1)?.duration ?? null,
      catalogWaitMs: performance.getEntriesByName("workflow-ai:boot:catalog-wait").at(-1)?.duration ?? null,
      interfaceMs: performance.getEntriesByName("workflow-ai:boot:interface").at(-1)?.duration ?? null,
    }), bypassCache)
    await network?.detach()

    const boundaries = ["chat:list", "chat:message", "chat:composer"]
    const longTasksBefore = (await readLongTasks(page))?.length ?? 0
    await page.evaluate(() => {
      window.__chatPerfCommits!.reset()
      performance.clearMeasures()
      if (window.__chatPerfLayoutShift !== null) window.__chatPerfLayoutShift = 0
    })
    const playback = page.evaluate(
      async ({ sessionId, chars, selector }) => {
        const gaps: number[] = []
        let last = performance.now()
        let sampling = true
        const sample = () => {
          const now = performance.now()
          gaps.push(now - last)
          last = now
          if (sampling) requestAnimationFrame(sample)
        }
        requestAnimationFrame(sample)
        const inputFrames: number[] = []
        const onKey = (event: KeyboardEvent) => {
          if (event.key !== "x") return
          // Dispatch to next animation frame, a lab proxy, not field INP.
          const start = event.timeStamp
          requestAnimationFrame(() => inputFrames.push(performance.now() - start))
        }
        document.addEventListener("keydown", onKey)
        const played = await window.__cogniaStreamReply!({ sessionId, chars, deltaChars: 20 })
        document.removeEventListener("keydown", onKey)
        sampling = false
        inputFrames.sort((a,b) => a-b)
        const sorted = [...gaps].sort((a, b) => a - b)
        return {
          ...played,
          overlappingKeys: inputFrames.length,
          p95KeyFrameMs: inputFrames[Math.floor(inputFrames.length * 0.95)] ?? null,
          medianFrameMs: Math.round(sorted[Math.floor(sorted.length / 2)] ?? 0),
          p95FrameMs: Math.round(sorted[Math.floor(sorted.length * 0.95)] ?? 0),
          worstFrameMs: Math.round(sorted.at(-1) ?? 0),
          transcriptDomBytes: document.querySelector(selector)?.innerHTML.length ?? 0,
          layoutShift:
            window.__chatPerfLayoutShift == null
              ? null
              : Math.round(window.__chatPerfLayoutShift * 1000) / 1000,
        }
      },
      { sessionId: seeded.sessionId, chars: streamChars, selector: LOG }
    )
    const typing = async () => {
      // Resolve against a real painted reply, after the fixture has started.
      await expect(page.locator(`${LOG} [data-msg-id^="stream-reply-"]`)).toBeVisible({timeout: 60_000})
      const start = Date.now()
      await page.keyboard.type("x".repeat(50), { delay: 30 })
      return Date.now() - start
    }
    const [stream, typingMs] = await Promise.all([playback, typing()])
    const streamCommits = await readBoundaryCommits(page, boundaries)
    const streamLongTasks = (await readLongTasks(page))?.slice(longTasksBefore) ?? null

    const perFrame = (commits: { count: number } | null) =>
      commits ? Math.round((commits.count / Math.max(1, stream.frames)) * 100) / 100 : null
    const snapshot = {
      dataset: datasetOf(TIER),
      trigger: TRIGGER,
      project: testInfo.project.name,
      shell: process.env.CHAT_PERF_SHELL === "web" ? "web" : "capacitor-mock",
      workload: seeded.workload,
      minimumWorkload: TIER.minimum,
      openMs,
      streamChars,
      stream: {
        ...stream,
        longTasks: summarizeLongTasks(streamLongTasks),
        commits: streamCommits,
        commitsPerFrame: Object.fromEntries(
          boundaries.map((id) => [id, perFrame(streamCommits[id] ?? null)])
        ),
      },
      boot,
      typing: {
        keystrokes: 50,
        durationMs: typingMs,
        overlappingKeys: stream.overlappingKeys,
        p95KeyFrameMs: stream.p95KeyFrameMs,
      },
      jsHeapUsedBytes: await readJsHeap(page),
    }

    const out = resolve(
      process.cwd(),
      `test-results/chat-render-perf-stream-${TIER.name}-${testInfo.project.name}.json`
    )
    mkdirSync(dirname(out), { recursive: true })
    writeFileSync(out, JSON.stringify(snapshot, null, 2))
    await testInfo.attach("chat-render-perf-stream", {
      body: JSON.stringify(snapshot, null, 2),
      contentType: "application/json",
    })
    console.log("[chat-render-perf-stream]", JSON.stringify(snapshot))

    // Workload and robustness only: the reply landed and the transcript kept its history.
    expectTierWorkload(seeded.workload)
    expect(stream.frames).toBeGreaterThan(0)
    expect(stream.overlappingKeys, "typing must overlap a live reply").toBe(50)
    if (TRIGGER.gated) expect(stream.p95KeyFrameMs).toBeLessThan(200)
    await expect(page.locator(`${LOG} [data-msg-id^="stream-reply-"]`)).toBeVisible()
    await expect(composer).toHaveValue(/x{50}/)
  })
})

/**
 * ADR-0127 §5 acceptance bars per tier (checked only under `CHAT_PERF_GATE=1`).
 * `openMs` is the spec's time-to-interactive proxy (navigate → first row
 * visible); `longTaskWorstMs` bounds the single worst main-thread block after
 * the finalized code fence has painted.
 */
const ADR0127_BARS: Record<
  string,
  { openMs?: number; longTaskTotalMs?: number; longTaskWorstMs?: number }
> = {
  "adr0127-long": { openMs: 800, longTaskTotalMs: 1500 },
  "adr0127-codeblock": { longTaskWorstMs: 100 },
}
