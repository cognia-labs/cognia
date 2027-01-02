/**
 * E2E: the conversation jump pill's position, and message permalinks.
 *
 * This exists because the defect it pins is invisible to every other layer of
 * the suite. The jump control used to be an `absolute bottom-4` child of the
 * scroll container itself, which makes it part of the scrollable content: it
 * was positioned against the *unscrolled* box and scrolled away with the
 * messages, so once you were more than about a viewport up — precisely when the
 * control exists at all — it was off-screen. jsdom has no layout engine, so no
 * unit test can tell a visible button from one parked 2000px above the viewport.
 *
 * Everything asserted here is therefore geometric. Behavioural questions (which
 * mode the pill offers, what a timeline row jumps to, how the landing mark
 * expires) belong to the co-located unit suites and are not repeated.
 *
 * The phone omits the desktop timeline minimap (shouldMountTimeline).
 * This lane measures the jump pill and permalink landing in the mobile viewport.
 */

import { expect, test, type Locator, type Page } from "@/tests/e2e/fixtures/test"
import { bootstrapStandaloneMobile } from "../helpers/db-reset"

/** Past VIRTUALIZE_THRESHOLD (40 messages) and long enough to overflow. */
const TURNS = 30

// `__cogniaSeedConversation` is declared globally by `lib/dev/expose-test-globals.tsx`
// (same TS program) — re-declaring it here would have to track that signature.

async function seedConversation(page: Page, turns = TURNS): Promise<string> {
  // The bridge mounts in an effect, so it is not on `window` the instant the
  // navigation settles.
  await page.waitForFunction(() => typeof window.__cogniaSeedConversation === "function", null, {
    timeout: 30_000,
  })
  const seeded = await page.evaluate(
    async (turns) => window.__cogniaSeedConversation!({ turns }),
    turns
  )
  return seeded.sessionId
}

/** The message list's scroll container. */
const LOG = '[role="log"]'

async function openHistoryAboveTail(page: Page) {
  const sessionId = await seedConversation(page)
  await page.goto(`/?session=${sessionId}&message=seed-u-0`, { waitUntil: "domcontentloaded" })
  const log = page.getByRole("log")
  await expect(log.locator('[data-msg-id="seed-u-0"]')).toBeInViewport({ timeout: 30_000 })

  // A jump ignores manual scrolls while settling. Reassigning zero at the top
  // emits no scroll event and leaves the return offer up until its timer expires.
  const pill = page.getByTestId("conversation-jump-pill")
  await expect
    .poll(async () => {
      await log.evaluate((el) => {
        el.scrollTop = el.scrollTop < 1 ? el.clientHeight / 3 : 0
      })
      return pill.evaluateAll((rows) => rows.map((row) => row.getAttribute("data-mode")))
    })
    .toEqual(["toBottom"])
  return pill
}

async function expectNewestReply(page: Page) {
  const log = page.getByRole("log")
  await expect(log.locator(`[data-msg-id="seed-a-${TURNS - 1}"]`)).toBeInViewport()
  await expect
    .poll(() => log.evaluate((el) => Math.abs(el.scrollHeight - el.scrollTop - el.clientHeight)))
    .toBeLessThan(40)
  await expect(page.getByTestId("conversation-jump-pill")).toHaveCount(0)
}

test.describe("conversation anchors", () => {
  test.beforeEach(async ({ page }) => {
    await bootstrapStandaloneMobile(page)
  })

  test("@critical a permalink stays on the table after a diagram and image load, then allows reading earlier images", async ({
    page,
  }) => {
    await page.waitForFunction(() => typeof window.__cogniaSeedConversation === "function", null, {
      timeout: 30_000,
    })
    const { sessionId } = await page.evaluate(() =>
      window.__cogniaSeedConversation!({
        turns: 5,
        media: { images: 2, imageLongEdge: 1568, charts: 1, chartNodes: 4, tableRows: 5 },
      })
    )
    await page.goto(`/?session=${sessionId}&message=seed-a-table`, {
      waitUntil: "domcontentloaded",
    })
    const log = page.getByRole("log")
    await expect(page).toHaveURL((url) => url.search === "", { timeout: 30_000 })
    await expect(log.locator("[data-mermaid-svg] svg")).toBeVisible({ timeout: 30_000 })
    const images = log.getByTestId("message-image-thumbnail").locator("img")
    await expect(images).toHaveCount(2)
    const expectLoaded = (image: Locator) =>
      expect
        .poll(() => image.evaluate((node: HTMLImageElement) => node.complete && node.naturalWidth > 0))
        .toBe(true)
    await expectLoaded(images.last())
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
        )
    )
    const table = log.locator('[data-msg-id="seed-a-table"]').getByRole("table")
    await expect(table).toBeInViewport({ ratio: 0.5 })

    const earlierImage = images.first()
    await table.tap()
    await earlierImage.scrollIntoViewIfNeeded()
    await expectLoaded(earlierImage)
    await expect(earlierImage).toBeInViewport()
  })

  test("@critical the jump pill stays inside the viewport when scrolled up", async ({ page }) => {
    const pill = await openHistoryAboveTail(page)
    await expect(pill).toBeVisible()

    // The real assertion. `toBeVisible` only proves the node is rendered and
    // not display:none — being INSIDE the viewport is what regressed, and what
    // no jsdom test can observe.
    const box = await pill.boundingBox()
    const viewport = page.viewportSize()
    expect(box).not.toBeNull()
    expect(box!.y).toBeGreaterThanOrEqual(0)
    expect(box!.y + box!.height).toBeLessThanOrEqual(viewport!.height)

    // And it does what it offers.
    await pill.click()
    await expectNewestReply(page)
  })

  test("the pill stays out of the way once the newest message is on screen", async ({ page }) => {
    await openHistoryAboveTail(page)
    await page.getByRole("log").evaluate((el) => {
      el.scrollTop = el.scrollHeight
    })
    await expectNewestReply(page)
  })

  test("a permalink reaches the first message when the list prepends earlier rows", async ({
    page,
  }) => {
    // 36 messages open in document flow, with only the newest rows mounted.
    const sessionId = await seedConversation(page, 18)
    await page.goto(`/?session=${sessionId}&message=seed-u-0`, { waitUntil: "domcontentloaded" })
    await expect(page).toHaveURL((url) => url.search === "", { timeout: 30_000 })
    await expect(page.locator(`${LOG} [data-msg-id="seed-u-0"]`)).toBeInViewport()
  })

  test("a permalink lands on the linked message and clears itself from the URL", async ({
    page,
  }) => {
    const sessionId = await seedConversation(page)
    const target = "seed-u-3"
    await page.goto(`/?session=${sessionId}&message=${target}`, {
      waitUntil: "domcontentloaded",
    })

    const row = page.locator(`${LOG} [data-msg-id="${target}"]`)
    await expect(row).toBeVisible({ timeout: 30_000 })
    await expect(row).toBeInViewport()

    const box = await row.boundingBox()
    const viewport = page.viewportSize()
    expect(box).not.toBeNull()
    expect(box!.y).toBeLessThan(viewport!.height)
    expect(box!.y + box!.height).toBeGreaterThan(0)

    // Consumed exactly once: a query left in place re-fires the jump on every
    // later render and pins the view to the linked message.
    await expect.poll(() => new URL(page.url()).search, { timeout: 10_000 }).toBe("")
  })
})
