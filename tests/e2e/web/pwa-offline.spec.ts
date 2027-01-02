import { once } from "node:events"
import { createServer, get as httpGet } from "node:http"
import { get as httpsGet } from "node:https"
import { expect, test as base } from "@/tests/e2e/fixtures/test"
import { closeHttpServer } from "../../../scripts/e2e/close-http-server.mjs"
import { completedOnboarding, ensureAppMounted, setCogniaSettings } from "../helpers/db-reset"
import { waitForServiceWorker } from "../helpers/service-worker"

const test = base.extend<{
  site: { origin: string; setOffline: (value: boolean) => Promise<void>; publishUpdate(): void }
}>({
  site: async ({ baseURL, context }, provideSite) => {
    // A worker may still reach the network after its page goes offline.
    // Cut connections at this test's own origin as well.
    if (!baseURL) throw new Error("Missing PWA base URL")
    const origin = new URL(baseURL)
    const get = origin.protocol === "https:" ? httpsGet : httpGet
    let updated = false
    const server = createServer((request, response) => {
      if (request.method !== "GET" || !request.url?.startsWith("/")) {
        response.writeHead(405).end()
        return
      }
      const changeWorker = updated && request.url.split("?")[0] === "/sw.js"
      const upstream = get(origin, { path: request.url }, (asset) => {
        // One extra byte makes the browser install the same exported worker as an update.
        if (changeWorker) {
          delete asset.headers["content-length"]
          delete asset.headers.etag
        }
        response.writeHead(asset.statusCode ?? 502, asset.headers)
        asset.on("error", () => response.destroy())
        if (changeWorker) asset.on("end", () => response.end("\n"))
        asset.pipe(response, { end: !changeWorker })
      })
      upstream.setTimeout(15_000, () => upstream.destroy(new Error("PWA upstream stalled")))
      upstream.on("error", () => response.destroy())
      response.on("close", () => {
        if (!response.writableFinished) upstream.destroy()
      })
    })
    let offline = false
    server.on("connection", (socket) => {
      if (offline) socket.destroy()
    })
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
    try {
      const address = server.address()
      if (!address || typeof address === "string") throw new Error("Missing PWA server address")
      await provideSite({
        origin: `http://127.0.0.1:${address.port}`,
        publishUpdate() {
          updated = true
        },
        async setOffline(value) {
          offline = value
          if (offline) server.closeAllConnections()
          await context.setOffline(value)
        },
      })
    } finally {
      await closeHttpServer(server)
    }
  },
})

test.use({ serviceWorkers: "allow" })

test.describe("PWA offline navigation", () => {
  test("@critical serves sw.js and the offline shell", async ({ page }) => {
    for (const url of ["/sw.js", "/offline.html"]) {
      const response = await page.request.get(url)
      expect(response.ok(), url).toBe(true)
    }
    const offlineHtml = await (await page.request.get("/offline.html")).text()
    expect(offlineHtml).toContain("offline")
  })

  test("@critical registers the service worker and controls the page", async ({ page }) => {
    await page.goto("/")
    // Serwist's registration resolves `ready` once active. When `clientsClaim`
    // is disabled (deferred-activation update contract), the first load is not
    // claimed in place; a subsequent navigation/reload is controlled.
    await waitForServiceWorker(page)
    let controlled = await page.evaluate(() => Boolean(navigator.serviceWorker?.controller))
    if (!controlled) {
      await page.reload()
      await waitForServiceWorker(page)
      controlled = await page.evaluate(() => Boolean(navigator.serviceWorker?.controller))
    }
    expect(controlled).toBe(true)
  })

  test("@critical serves the offline fallback for an uncached navigation while offline", async ({
    page,
    site,
  }) => {
    await page.goto(site.origin)
    await waitForServiceWorker(page)
    if (!(await page.evaluate(() => Boolean(navigator.serviceWorker.controller))))
      await page.reload()
    expect(await page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true)
    expect(await page.evaluate(async () => Boolean(await caches.match("/inbox/all")))).toBe(false)

    await site.setOffline(true)
    // A route never visited this session has no runtime-cached HTML, so the
    // SW's document fallback must answer — not a browser error page.
    await page.goto(`${site.origin}/inbox/all`, { waitUntil: "domcontentloaded" })
    // The copy uses a typographic apostrophe — match on the heading role,
    // not the literal text.
    await expect(page.getByRole("heading", { name: /offline/i })).toBeVisible()

    await site.setOffline(false)
    await page.goto(site.origin)
    await expect(page.locator('link[rel="manifest"]')).toBeAttached()
  })

  test("@critical a worker update waits for confirmation in About and then takes control", async ({
    page,
    site,
  }) => {
    await page.goto(site.origin, { waitUntil: "domcontentloaded" })
    await ensureAppMounted(page, { onboarding: "completed" })
    await setCogniaSettings(page, completedOnboarding)
    await waitForServiceWorker(page)
    const url = `${site.origin}/settings?section=about`
    await page.goto(url, { waitUntil: "domcontentloaded" })
    const card = page.getByTestId("install-app-card")
    const notice = card.getByTestId("pwa-update-banner")
    await expect(card).toBeVisible()
    await expect(notice).toHaveCount(0)
    const started = await page.evaluate(() => performance.timeOrigin)
    site.publishUpdate()
    await page.evaluate(async () => {
      const registration = await navigator.serviceWorker.getRegistration()
      if (!registration || !navigator.serviceWorker.controller)
        throw Error("Uncontrolled About page")
      await registration.update()
    })
    await expect(notice).toBeVisible()
    expect(
      await page.evaluate(async () => {
        const registration = await navigator.serviceWorker.getRegistration()
        const next = registration?.waiting
        if (!next) throw Error("Updated worker did not wait for confirmation")
        navigator.serviceWorker.addEventListener(
          "controllerchange",
          () => {
            sessionStorage.setItem(
              "updated-controller",
              String(navigator.serviceWorker.controller === next)
            )
          },
          { once: true }
        )
        return performance.timeOrigin
      })
    ).toBe(started)
    await Promise.all([
      page.waitForEvent("framenavigated", {
        predicate: (frame) => frame === page.mainFrame(),
        timeout: 20_000,
      }),
      notice.getByRole("button", { name: "Reload now" }).click(),
    ])
    await expect(page).toHaveURL(url)
    await expect(card).toBeVisible()
    await waitForServiceWorker(page)
    expect(
      await page.evaluate(async () => ({
        confirmed: sessionStorage.getItem("updated-controller"),
        waiting: Boolean((await navigator.serviceWorker.getRegistration())?.waiting),
      }))
    ).toEqual({ confirmed: "true", waiting: false })
    await expect(notice).toHaveCount(0)
  })

  test("@critical opens a visited page offline once there is an account", async ({
    page,
    site,
  }) => {
    test.setTimeout(120_000)
    // An account's first load fetches a few hundred files of the model catalog.
    // Kept in the same cache as the pages, they pushed every page out of it.
    await page.goto(site.origin, { waitUntil: "domcontentloaded" })
    await ensureAppMounted(page)
    await setCogniaSettings(page, completedOnboarding)
    await waitForServiceWorker(page)
    const ops = page.getByTestId("workflow-approvals-ops")
    await page.goto(`${site.origin}/workflows/approvals`)
    await expect(ops).toBeVisible({ timeout: 30_000 })
    await expect
      .poll(() =>
        page.evaluate(async () => {
          if (!navigator.serviceWorker.controller) return "not controlled"
          const html = await caches.match("/workflows/approvals", { cacheName: "page-documents" })
          if (!html?.ok) return "approvals document missing"
          const cached = await caches.open("next-build-output")
          const paths = new Set((await cached.keys()).map((request) => request.url))
          const scripts = Array.from(document.scripts)
            .filter((script) => !script.noModule)
            .map((script) => script.src)
            .filter((src) => src.startsWith(location.origin + "/_next/static/"))
          return scripts.length
            ? scripts.filter((src) => !paths.has(src))
            : "no application scripts"
        })
      )
      .toEqual([])

    await site.setOffline(true)
    await page.goto(`${site.origin}/workflows/approvals?from=bookmark`, {
      waitUntil: "domcontentloaded",
    })
    await expect(ops).toBeVisible({ timeout: 30_000 })

    // The query of a page is not what it is stored under, nor kept anywhere.
    const stored = await page.evaluate(async () => {
      const cache = await caches.open("page-documents")
      return (await cache.keys()).map(
        (request) => new URL(request.url).pathname + new URL(request.url).search
      )
    })
    expect(stored).toContain("/workflows/approvals")
    expect(stored.filter((key) => key.includes("?"))).toEqual([])
  })
})
