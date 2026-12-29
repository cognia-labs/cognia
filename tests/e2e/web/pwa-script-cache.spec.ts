/**
 * E2E: a page controlled by the service worker gets every cached script.
 *
 * Static lane only, like `pwa-install.spec.ts`: dev builds emit no worker.
 *
 * Chromium 158 to 160 reports a cached script as `net::ERR_ABORTED` when the
 * worker collects garbage between the end of the script's body and the arrival
 * of its V8 code cache (`lib/pwa/script-cache-first.ts`). On its own that hits
 * about one page load in a hundred, so this test keeps collecting garbage in
 * the worker while a blank page requests the app's chunks in small batches.
 * With plain `CacheFirst` about one batch in twenty lost a script.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"

/** More scripts per page keep it too busy to hit the gap. */
const BATCH_SIZE = 40
/** V8 stores the code cache once a script has been used a few times. */
const WARM_UP_ROUNDS = 4
const CHECKED_BATCHES = 150

test.use({ launchOptions: { args: ["--js-flags=--expose-gc"] } })

test("no cached script is aborted while the worker collects garbage", async ({
  browserName,
  context,
  page,
}) => {
  test.skip(browserName !== "chromium", "forces garbage collection through a V8 flag")
  test.setTimeout(120_000)

  await page.goto("/")
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined))
  await page.waitForLoadState("networkidle")
  // Without the bundler's runtime the other chunks only register themselves,
  // so the blank page never starts the app.
  const chunks = await page.evaluate(() => [
    ...new Set(
      performance
        .getEntriesByType("resource")
        .map((entry) => new URL(entry.name).pathname)
        .filter((path) => /^\/_next\/static\/chunks\/(?!webpack-).*\.js$/.test(path))
    ),
  ])
  expect(chunks.length).toBeGreaterThan(BATCH_SIZE)

  const batches: string[][] = []
  for (let at = 0; at < chunks.length; at += BATCH_SIZE) {
    batches.push(chunks.slice(at, at + BATCH_SIZE))
  }

  const loadBatch = async (batch: string[]) => {
    await page.goto("/offline.html")
    return page.evaluate(async (paths) => {
      const failed = await Promise.all(
        paths.map(
          (path) =>
            new Promise<string | null>((resolve) => {
              const script = document.createElement("script")
              script.src = path
              script.onload = () => resolve(null)
              script.onerror = () => resolve(path)
              document.head.append(script)
            })
        )
      )
      return {
        controlled: navigator.serviceWorker.controller !== null,
        failed: failed.filter((path) => path !== null),
      }
    }, batch)
  }

  for (let round = 0; round < WARM_UP_ROUNDS; round++) {
    for (const batch of batches) await loadBatch(batch)
  }

  const worker = context.serviceWorkers()[0]
  expect(worker, "the export registers its worker").toBeDefined()
  await worker.evaluate(() => {
    const { gc } = globalThis as unknown as { gc: () => void }
    setInterval(gc, 4)
  })

  for (let i = 0; i < CHECKED_BATCHES; i++) {
    expect(await loadBatch(batches[i % batches.length]), `batch ${i}`).toEqual({
      controlled: true,
      failed: [],
    })
  }
})
