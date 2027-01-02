/**
 * E2E: a page controlled by the service worker gets every cached script.
 *
 * Runs on Chromium against the static export.
 *
 * Chromium 158 to 160 reports a cached script as `net::ERR_ABORTED` when the
 * worker collects garbage between the end of the script's body and the arrival
 * of its V8 code cache (`lib/pwa/script-cache-first.ts`). On its own that hits
 * about one page load in a hundred, so this test keeps collecting garbage in
 * the worker while a blank page requests the app's chunks in small batches.
 * With plain `CacheFirst` about one batch in twenty lost a script.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import { waitForServiceWorker } from "../helpers/service-worker"

/** More scripts per page keep it too busy to hit the gap. */
const BATCH_SIZE = 40
/** V8 stores the code cache once a script has been used a few times. */
const WARM_UP_ROUNDS = 4
const CHECKED_BATCHES = 150

test.use({ launchOptions: { args: ["--js-flags=--expose-gc"] } })

test("no cached script is aborted while the worker collects garbage", async ({ context, page }) => {
  test.setTimeout(120_000)

  await page.goto("/")
  await waitForServiceWorker(page)
  // Without the bundler's runtime the other chunks only register themselves,
  // so the blank page never starts the app.
  const loadedChunks = () =>
    page.evaluate(() => [
      ...new Set(
        performance
          .getEntriesByType("resource")
          .map((entry) => new URL(entry.name).pathname)
          .filter((path) => /^\/_next\/static\/chunks\/(?!webpack-).*\.js$/.test(path))
      ),
    ])
  await expect.poll(async () => (await loadedChunks()).length).toBeGreaterThan(BATCH_SIZE)
  const chunks = await loadedChunks()

  const batches: string[][] = []
  for (let at = 0; at < chunks.length; at += BATCH_SIZE) {
    batches.push(chunks.slice(at, at + BATCH_SIZE))
  }

  const loadBatch = async (batch: string[], label: string) => {
    await page.goto("/offline.html", { waitUntil: "domcontentloaded", timeout: 10_000 })
    const result = await page.evaluate(async (paths) => {
      const pending = new Set(paths)
      const failed: string[] = []
      await new Promise<void>((resolve) => {
        const deadline = window.setTimeout(resolve, 8_000)
        for (const path of paths) {
          const script = document.createElement("script")
          script.src = path
          const finish = (event: Event) => {
            if (event.type === "error") failed.push(path)
            pending.delete(path)
            if (!pending.size) {
              window.clearTimeout(deadline)
              resolve()
            }
          }
          script.addEventListener("load", finish)
          script.addEventListener("error", finish)
          document.head.append(script)
        }
      })
      return {
        controlled: Boolean(navigator.serviceWorker.controller),
        failed,
        pending: [...pending],
      }
    }, batch)
    expect(result, label).toEqual({ controlled: true, failed: [], pending: [] })
  }

  for (let round = 0; round < WARM_UP_ROUNDS; round++) {
    for (const [i, batch] of batches.entries())
      await loadBatch(batch, `warm-up ${round}, batch ${i}`)
  }
  await expect
    .poll(() =>
      page.evaluate(async (paths) => {
        const cache = await caches.open("next-build-output")
        const keys = new Set((await cache.keys()).map((request) => request.url))
        return paths.filter((path) => !keys.has(location.origin + path))
      }, chunks)
    )
    .toEqual([])

  const worker = context.serviceWorkers()[0]
  expect(worker, "the export registers its worker").toBeDefined()
  const pressure = await worker.evaluateHandle(() => {
    const { gc } = globalThis as unknown as { gc: () => void }
    if (typeof gc !== "function") throw Error("Worker GC is unavailable")
    let cycles = 0
    const timer = setInterval(() => {
      gc()
      cycles++
    }, 4)
    return {
      stop: () => {
        clearInterval(timer)
        return cycles
      },
    }
  })
  let cycles: number
  try {
    for (let i = 0; i < CHECKED_BATCHES; i++) {
      await loadBatch(batches[i % batches.length], `batch ${i}`)
    }
  } finally {
    cycles = await pressure.evaluate((run) => run.stop())
    await pressure.dispose()
  }
  expect(cycles, "the worker collected garbage during cache reads").toBeGreaterThan(0)
})
