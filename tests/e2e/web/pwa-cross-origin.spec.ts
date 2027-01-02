/**
 * E2E: the service worker never answers for another server.
 *
 * The static export activates the service worker.
 *
 * Serwist's default rules stored every cross-origin answer for an hour and
 * returned it as a success once the server was gone, `no-store` or not. The
 * test runs a real server, because `page.route` does not see the requests a
 * worker makes.
 */

import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"

import { expect, test, type Page } from "@/tests/e2e/fixtures/test"
import { closeHttpServer } from "../../../scripts/e2e/close-http-server.mjs"
import { waitForServiceWorker } from "../helpers/service-worker"

const LEFTOVER_CACHE = "cross-origin"

/** A 1x1 transparent GIF. */
const PIXEL = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64")

async function startServer(): Promise<{ server: Server; origin: string; hits: string[] }> {
  const hits: string[] = []
  const server = createServer((request, response) => {
    hits.push(request.url ?? "")
    response.setHeader("Access-Control-Allow-Origin", "*")
    if (request.url === "/pixel.gif") {
      response.setHeader("Content-Type", "image/gif")
      response.end(PIXEL)
      return
    }
    response.setHeader("Content-Type", "application/json")
    response.setHeader("Cache-Control", "no-store")
    response.end(JSON.stringify({ answer: hits.length }))
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject)
      resolve()
    })
  })
  return { server, origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, hits }
}

async function stopServer(server: Server): Promise<void> {
  if (server.listening) await closeHttpServer(server)
}

/** Every URL in Cache Storage, and every URL Serwist tracks to expire it. */
async function storedUrls(page: Page): Promise<string[]> {
  return page.evaluate(async () => {
    const urls: string[] = []
    for (const name of await caches.keys()) {
      const cache = await caches.open(name)
      for (const request of await cache.keys()) urls.push(request.url)
    }
    const databases = await indexedDB.databases()
    if (!databases.some((database) => database.name === "serwist-expiration")) return urls
    const tracked = await new Promise<{ url: string }[]>((resolve, reject) => {
      const opening = indexedDB.open("serwist-expiration")
      opening.onerror = () => reject(opening.error)
      opening.onsuccess = () => {
        const reading = opening.result.transaction("cache-entries").objectStore("cache-entries")
        const all = reading.getAll() as IDBRequest<{ url: string }[]>
        all.onerror = () => reject(all.error)
        all.onsuccess = () => {
          opening.result.close()
          resolve(all.result)
        }
      }
    })
    return [...urls, ...tracked.map((entry) => entry.url)]
  })
}

test.use({ serviceWorkers: "allow" })

test.describe("requests to other origins", () => {
  let server: Server
  let origin: string
  let hits: string[]

  test.beforeEach(async () => {
    ;({ server, origin, hits } = await startServer())
  })
  test.afterEach(() => stopServer(server))

  test("a request fails once its server is gone, and nothing of it is stored", async ({ page }) => {
    await page.goto("/")
    await waitForServiceWorker(page)
    await page.goto("/workflows")
    await page.waitForFunction(() => navigator.serviceWorker.controller !== null)

    const ask = (path: string) =>
      page.evaluate(
        (url) =>
          fetch(url).then(
            async (response) => ({ status: response.status, body: await response.text() }),
            () => "failed" as const
          ),
        origin + path
      )
    // The second path is one the worker caches for the app's own server.
    const paths = ["/v1/items?token=secret", "/plugins/list"]
    for (const [index, path] of paths.entries()) {
      expect(await ask(path)).toEqual({ status: 200, body: `{"answer":${index + 1}}` })
    }
    const image = await page.evaluate(
      (src) =>
        new Promise<boolean>((resolve) => {
          const element = new Image()
          element.onload = () => resolve(true)
          element.onerror = () => resolve(false)
          element.src = src
        }),
      `${origin}/pixel.gif`
    )
    expect(image).toBe(true)
    expect(hits).toEqual([...paths, "/pixel.gif"])

    // The worker stores a copy after it has answered. The image's copy shows
    // that this has happened, so a missing one was not written.
    await expect
      .poll(async () => (await storedUrls(page)).filter((url) => url.startsWith(origin)))
      .toEqual([`${origin}/pixel.gif`, `${origin}/pixel.gif`])

    await stopServer(server)
    for (const path of paths) expect(await ask(path)).toBe("failed")
  })

  test("the update deletes answers an earlier version stored", async ({ page }) => {
    // The offline page registers no worker, so nothing has been cleaned up yet.
    await page.goto("/offline.html")
    await page.evaluate(
      async ({ name, url }) => {
        const cache = await caches.open(name)
        await cache.put(url, new Response("old answer"))
      },
      { name: LEFTOVER_CACHE, url: `${origin}/v1/items` }
    )
    expect(await storedUrls(page)).toEqual([`${origin}/v1/items`])

    await page.goto("/")
    await waitForServiceWorker(page)
    await expect.poll(() => page.evaluate((name) => caches.has(name), LEFTOVER_CACHE)).toBe(false)
  })
})
