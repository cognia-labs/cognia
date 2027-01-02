/**
 * E2E: public zero-knowledge share viewer (ADR-0037).
 *
 * Contract: an anonymous browser fetches only the opaque envelope by public
 * code, decrypts it with the URL-fragment key, and renders the payload. The
 * key must never appear in the HTTP request. Passphrase and unavailable-link
 * branches are part of the same recipient-facing contract.
 *
 * The first block seeds an account and a same-origin `shareUrl` first; the
 * public page reads the same either way. "opening a link in the app copy"
 * follows the page's link to `/share/import`, where an account can import.
 * "anonymous visitor" seeds nothing: the
 * link is the first thing the browser ever loads, as on the public deployment
 * (ADR-0037, "The anonymous visitor").
 */

import { expect, test, type Page } from "@/tests/e2e/fixtures/test"
import { deriveShareBlobKey, encryptShareBlobChunk } from "@/lib/share/blob-crypto"
import { prepareShareFileEntry } from "@/lib/share/blobs"
import {
  encryptSharePayload,
  encryptSharePayloadWithMaterial,
  prepareShareKeyMaterial,
} from "@/lib/share/crypto"
import { bytesShareSource } from "@/lib/share/file-sources"
import { encodeShareKey, generateShareKey } from "@/lib/share/keys"
import type { ShareEnvelopeV1, SharePayload } from "@/lib/share/types"
import { ensureAppMounted, readDexieRows, setCogniaSettings } from "../helpers/db-reset"

const SHARE_CODE = "e2e-public-share"
const SHARE_TEXT = "decrypted public share e2e marker"

const PAYLOAD: SharePayload = {
  kind: "chat-text",
  mime: "text/plain",
  data: SHARE_TEXT,
  encoding: "utf8",
  title: "E2E Public Share",
}

async function prepareViewer(page: Page): Promise<void> {
  await ensureAppMounted(page, { onboarding: "completed" })
  await setCogniaSettings(page, { shareUrl: new URL(page.url()).origin })
}

async function encryptedFixture(passphrase?: string): Promise<{
  envelope: ShareEnvelopeV1
  encodedKey: string
}> {
  const key = generateShareKey()
  return {
    envelope: await encryptSharePayload(PAYLOAD, key, passphrase),
    encodedKey: encodeShareKey(key),
  }
}

/**
 * Answer the envelope read wherever it is sent. The seeded viewer reads its
 * own origin; a visitor with no settings reads the build-time endpoint, which
 * is another origin, so the reply carries the same `*` CORS header the real
 * Worker does.
 */
async function serveEnvelopeReads(
  page: Page,
  envelope: ShareEnvelopeV1,
  burnAfterRead = false
): Promise<string[]> {
  const requestedUrls: string[] = []
  await page.route(`**/v1/share/${SHARE_CODE}/metadata`, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      headers: { "access-control-allow-origin": "*" },
      body: JSON.stringify({
        passphrase: Boolean(envelope.pp),
        burnAfterRead,
        ...(burnAfterRead ? { maxViews: 1 } : {}),
      }),
    })
  })
  await page.route(`**/v1/share/${SHARE_CODE}`, async (route) => {
    requestedUrls.push(route.request().url())
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      headers: { "access-control-allow-origin": "*" },
      body: JSON.stringify({ envelope }),
    })
  })
  return requestedUrls
}

async function serveEnvelope(page: Page, envelope: ShareEnvelopeV1): Promise<() => string | null> {
  const requestedUrls = await serveEnvelopeReads(page, envelope)
  return () => requestedUrls.at(-1) ?? null
}

/** IndexedDB databases that exist in this browser profile. */
async function databaseNames(page: Page): Promise<string[]> {
  return page.evaluate(async () =>
    (await indexedDB.databases()).map((db) => db.name ?? "").filter(Boolean)
  )
}

test.describe("public share viewer", () => {
  // Visiting the app first installs a worker that can forward metadata reads
  // to the public endpoint outside Playwright's page routes.
  test.use({ serviceWorkers: "block" })

  test.beforeEach(async ({ page }) => {
    await prepareViewer(page)
  })

  test("@smoke @critical keeps the fragment key local and renders the payload", async ({
    page,
  }) => {
    const { envelope, encodedKey } = await encryptedFixture()
    const requestedUrl = await serveEnvelope(page, envelope)

    await page.goto(`/share/view?c=${SHARE_CODE}#k=${encodedKey}`, {
      waitUntil: "domcontentloaded",
    })

    await expect(page.getByText(SHARE_TEXT)).toBeVisible({ timeout: 20_000 })
    await expect(page).toHaveTitle("E2E Public Share · cognia")

    expect(requestedUrl()).not.toBeNull()
    expect(new URL(requestedUrl()!).hash).toBe("")
    expect(requestedUrl()).not.toContain(encodedKey)
  })

  test("requires the out-of-band passphrase and recovers after a wrong attempt", async ({
    page,
  }) => {
    const passphrase = "correct horse battery staple"
    const { envelope, encodedKey } = await encryptedFixture(passphrase)
    const requestedUrls = await serveEnvelopeReads(page, envelope, true)

    await page.goto(`/share/view?c=${SHARE_CODE}#k=${encodedKey}`, {
      waitUntil: "domcontentloaded",
    })

    const input = page.getByLabel("Passphrase", { exact: true })
    await expect(input).toBeVisible({ timeout: 20_000 })
    expect(requestedUrls).toHaveLength(0)
    await input.fill("wrong passphrase")
    await page.getByRole("button", { name: "Unlock" }).click()
    await expect(page.getByText(/passphrase didn.t work/i)).toBeVisible({ timeout: 20_000 })

    expect(requestedUrls).toHaveLength(1)
    await input.fill(passphrase)
    await page.getByRole("button", { name: "Unlock" }).click()
    await expect(page.getByText(SHARE_TEXT)).toBeVisible({ timeout: 20_000 })
    expect(requestedUrls).toHaveLength(1)
  })

  test("shows the unavailable state when the share was expired, burned, or revoked", async ({
    page,
  }) => {
    const { encodedKey } = await encryptedFixture()
    let metadataReads = 0
    await page.route(`**/v1/share/${SHARE_CODE}/metadata`, async (route) => {
      metadataReads++
      await route.fulfill({
        status: 404,
        contentType: "application/json",
        headers: { "access-control-allow-origin": "*" },
        body: "{}",
      })
    })

    await page.goto(`/share/view?c=${SHARE_CODE}#k=${encodedKey}`, {
      waitUntil: "domcontentloaded",
    })

    await expect(
      page.getByRole("heading", { name: "This link is no longer available" })
    ).toBeVisible({ timeout: 20_000 })
    expect(metadataReads).toBe(1)
  })
})

test.describe("files in a shared link", () => {
  test.use({ serviceWorkers: "block" })

  // A file the page opened is not a file on the disk. The first save meets a
  // full disk; the second must not cost the reader another view.
  test("@critical saves a large file again after the disk refused it, on the same view", async ({
    page,
  }) => {
    const bytes = new Uint8Array(9 * 1024 * 1024).map((_, i) => i % 251)
    const key = generateShareKey()
    const material = await prepareShareKeyMaterial(key)
    const entry = await prepareShareFileEntry(
      { path: "/workspace/data.bin", name: "data.bin", mime: "application/octet-stream" },
      bytesShareSource(bytes)
    )
    const envelope = await encryptSharePayloadWithMaterial(
      { ...PAYLOAD, kind: "file-bundle", data: "", title: "Shared files", files: [entry] },
      material
    )
    const blobKey = await deriveShareBlobKey(material.bytes, entry.blobId)
    const headers = { "access-control-allow-origin": "*" }
    let views = 0
    await page.route(`**/v1/share/${SHARE_CODE}/metadata`, (route) =>
      route.fulfill({ headers, json: { passphrase: false, burnAfterRead: true, maxViews: 1 } })
    )
    await page.route(`**/v1/share/${SHARE_CODE}`, (route) => {
      views++
      return route.fulfill({
        headers,
        json: { envelope, readTicket: "ticket", readTicketExpiresAt: Date.now() + 600_000 },
      })
    })
    await page.route(`**/v1/share/${SHARE_CODE}/blobs/${entry.blobId}/*`, async (route) => {
      expect(route.request().headers()["x-read-ticket"]).toBe("ticket")
      const index = Number(new URL(route.request().url()).pathname.split("/").at(-1))
      const chunk = bytes.subarray(index * entry.chunkSize, (index + 1) * entry.chunkSize)
      const sealed = await encryptShareBlobChunk(
        blobKey,
        {
          code: SHARE_CODE,
          blobId: entry.blobId,
          ivPrefix: entry.ivPrefix,
          index,
          chunkCount: entry.chunkCount,
        },
        chunk
      )
      await route.fulfill({
        headers,
        contentType: "application/octet-stream",
        body: Buffer.from(sealed),
      })
    })
    await page.addInitScript(() => {
      const disk = { attempts: 0, aborted: 0, written: 0, closed: false }
      Object.assign(window, {
        __disk: disk,
        showSaveFilePicker: async () => {
          const attempt = ++disk.attempts
          return {
            name: "data.bin",
            createWritable: async () => ({
              write: async (chunk: Uint8Array) => {
                if (attempt === 1) throw new DOMException("disk full", "QuotaExceededError")
                disk.written += chunk.byteLength
              },
              close: async () => void (disk.closed = true),
              abort: async () => void disk.aborted++,
            }),
          }
        },
      })
    })

    await page.goto(`/share/view?c=${SHARE_CODE}#k=${encodeShareKey(key)}`, {
      waitUntil: "domcontentloaded",
    })
    await page.getByRole("button", { name: "Open share" }).click({ timeout: 20_000 })
    await page.getByRole("button", { name: "Download data.bin" }).click({ timeout: 20_000 })
    await expect(page.getByText(/This device couldn.t save the file/)).toBeVisible({
      timeout: 20_000,
    })
    await page.getByRole("button", { name: "Save again" }).click()
    await expect(page.getByText("Saved to this device.")).toBeVisible({ timeout: 20_000 })

    const disk = await page.evaluate(() => (window as unknown as { __disk: object }).__disk)
    expect(disk).toEqual({ attempts: 2, aborted: 1, written: bytes.length, closed: true })
    expect(views).toBe(1)
  })
})

test.describe("opening a link in the app copy", () => {
  test.use({ serviceWorkers: "block" })

  // `/share/view` is a public document with no application runtime, so it
  // offers no import. Where the app serves the origin it links to
  // `/share/import`, the app's copy of the same link, where an account can.
  test("@critical carries the link and key into the app and saves the template to the account", async ({
    page,
  }, testInfo) => {
    await ensureAppMounted(page, { onboarding: "completed" })
    const accountEndpoint = "https://account-api.invalid"
    await setCogniaSettings(page, { shareUrl: accountEndpoint })
    const key = generateShareKey()
    const encodedKey = encodeShareKey(key)
    const shared = {
      name: "E2E shared template",
      body: "Summarise {{topic}} in three bullets.",
      params: [{ id: "topic", label: "Topic", required: true, kind: "string" }],
    }
    const template: SharePayload = {
      kind: "chat-template",
      mime: "application/json",
      encoding: "utf8",
      title: "E2E Shared Template",
      data: JSON.stringify({ kind: "chat-template", ...shared }),
    }
    const savedTemplates = () => readDexieRows(page, { table: "chatTemplates" })
    const requestedUrls = await serveEnvelopeReads(page, await encryptSharePayload(template, key))

    await page.goto(`/share/view?c=${SHARE_CODE}#k=${encodedKey}`, {
      waitUntil: "domcontentloaded",
    })
    await expect(page.getByTestId("share-chat-template")).toBeVisible({ timeout: 30_000 })
    await expect(page.getByTestId("share-view-root")).toHaveAttribute(
      "data-share-view-mode",
      "public"
    )
    await expect(page.getByTestId("share-add-to-library")).toHaveCount(0)

    const started = await page.evaluate(() => ({
      origin: performance.timeOrigin,
      now: performance.now(),
    }))
    await page.getByTestId("share-open-in-app").click()
    await expect(page.getByTestId("share-add-to-library")).toBeVisible({ timeout: 30_000 })
    await expect(page.getByTestId("share-view-root")).toHaveAttribute("data-share-view-mode", "app")
    const location = new URL(page.url())
    expect(location.pathname).toMatch(/^\/share\/import(?:\/|\.html)?$/)
    expect(location.searchParams.get("c")).toBe(SHARE_CODE)
    expect(location.searchParams.get("source")).toBe("public")
    expect(location.hash).toBe(`#k=${encodedKey}`)
    const navigation = await page.evaluate(
      ({ origin, now }) => ({
        sameDocument: performance.timeOrigin === origin,
        durationMs: performance.timeOrigin === origin ? performance.now() - now : null,
        build: document.querySelector<HTMLMetaElement>('meta[name="cognia-build"]')?.content,
      }),
      started
    )
    await testInfo.attach("share-import-navigation", {
      body: JSON.stringify(navigation),
      contentType: "application/json",
    })
    expect(navigation.sameDocument).toBe(true)
    // One read per copy; neither re-reads on a re-render.
    expect(requestedUrls).toHaveLength(2)
    expect(requestedUrls[1]).toBe(requestedUrls[0])
    expect(new URL(requestedUrls[0]!).origin).not.toBe(accountEndpoint)

    const originalCount = (await savedTemplates()).length
    const add = page.getByRole("button", { name: "Add to my library", exact: true })
    await add.click()
    await expect(page.getByText("Added", { exact: true })).toBeVisible()
    await expect(add).toBeDisabled()
    expect(requestedUrls).toHaveLength(2)

    await page.goto(`/share/import?c=${SHARE_CODE}#k=${encodedKey}`, {
      waitUntil: "domcontentloaded",
    })
    await expect(page.getByTestId("share-add-to-library")).toBeVisible({ timeout: 30_000 })
    expect(new URL(requestedUrls[2]!).origin).toBe(accountEndpoint)
    expect(await savedTemplates()).toHaveLength(originalCount + 1)

    await page.route(`**/v1/share/${SHARE_CODE}/metadata`, (route) =>
      route.fulfill({
        headers: { "access-control-allow-origin": "*" },
        json: { passphrase: false, burnAfterRead: false, maxViews: 1 },
      })
    )
    await page.goto(`/share/view?c=${SHARE_CODE}#k=${encodedKey}`, {
      waitUntil: "domcontentloaded",
    })
    await page.getByRole("link", { name: "Open in Cognia" }).click()
    await expect(page.getByTestId("share-view-root")).toHaveAttribute("data-share-view-mode", "app")
    expect(requestedUrls).toHaveLength(3)
    await page.getByRole("button", { name: "Open share", exact: true }).click()
    await expect(page.getByTestId("share-add-to-library")).toBeVisible({ timeout: 30_000 })
    expect(requestedUrls).toHaveLength(4)
    expect(requestedUrls[3]).toBe(requestedUrls[0])
    for (const url of requestedUrls) expect(url).not.toContain(encodedKey)

    await page.goto("/settings?section=chatTemplates", { waitUntil: "domcontentloaded" })
    const library = page.getByTestId("chat-templates-section")
    const item = library.getByRole("button", { name: /^E2E shared template/ })
    await expect(item).toHaveCount(1)
    await expect(item).toContainText(shared.body)
    await item.click()
    await expect(library.getByRole("heading", { name: shared.name })).toBeVisible()
    await expect(library.getByRole("button", { name: "Fill topic" })).toBeVisible()
    await expect(library.getByText("1 required left", { exact: true })).toBeVisible()
  })
})

test.describe("anonymous visitor (no local account)", () => {
  // No `prepareViewer`: nothing is seeded, and the link is this browser's
  // first navigation. The regression this guards is the first-run form (and,
  // after it, the onboarding redirect that dropped `?c=…#k=…`) standing in
  // front of the share on the public deployment. `/share/view` is a public
  // document (`app/(public)`) that never mounts the account runtime, so this
  // holds on the dev server too, where the runtime would otherwise provision a
  // disposable account in every fresh profile.

  test("replaces stale content when correcting a fragment and navigating history", async ({
    page,
  }) => {
    const { envelope, encodedKey } = await encryptedFixture()
    const requestedUrls = await serveEnvelopeReads(page, envelope)
    await page.goto(`/share/view?c=${SHARE_CODE}`, { waitUntil: "domcontentloaded" })
    const invalid = page.getByText("This is not a valid share link.")
    await expect(invalid).toBeVisible()
    expect(requestedUrls).toHaveLength(0)
    await page.evaluate((key) => {
      window.location.hash = "k=" + key
    }, encodedKey)
    await expect(page.getByText(SHARE_TEXT)).toBeVisible()
    expect(requestedUrls).toHaveLength(1)
    await page.goBack()
    await expect(invalid).toBeVisible()
    await expect(page.getByText(SHARE_TEXT)).toHaveCount(0)
    await page.goForward()
    await expect(page.getByText(SHARE_TEXT)).toBeVisible()
    expect(requestedUrls).toHaveLength(2)
    await page.evaluate(() => window.history.pushState(null, "", "?c=next"))
    await expect(invalid).toBeVisible()
    await expect(page.getByText(SHARE_TEXT)).toHaveCount(0)
  })

  test("recovers one counted unlock after a lost response and retries a wrong passphrase locally", async ({
    page,
  }) => {
    const passphrase = "guest phrase"
    const { envelope, encodedKey } = await encryptedFixture(passphrase)
    const legacyReads = await serveEnvelopeReads(page, envelope)
    const claims: string[] = []
    const headers = {
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "POST,GET,OPTIONS",
      "access-control-allow-headers": "Idempotency-Key",
      "access-control-expose-headers": "X-Share-Claim,X-Share-Time",
    }
    await page.route(`**/v1/share/${SHARE_CODE}/metadata`, (route) =>
      route.fulfill({
        headers: { ...headers, "X-Share-Claim": "1", "X-Share-Time": String(Date.now()) },
        json: { passphrase: true, burnAfterRead: false, maxViews: 1 },
      })
    )
    await page.route(`**/v1/share/${SHARE_CODE}/claim`, async (route) => {
      const request = route.request()
      if (request.method() === "OPTIONS") return route.fulfill({ headers, status: 204 })
      expect(request.method()).toBe("POST")
      expect(request.postData()).toBeFalsy()
      expect(request.url()).not.toContain(encodedKey)
      const key = await request.headerValue("idempotency-key")
      expect(key).toMatch(/^[0-9a-f]{64}$/)
      claims.push(key!)
      if (claims.length === 1) return route.abort("failed")
      await route.fulfill({ headers, json: { envelope } })
    })
    await page.goto(`/share/view?c=${SHARE_CODE}#k=${encodedKey}`, {
      waitUntil: "domcontentloaded",
    })
    const input = page.getByLabel("Passphrase", { exact: true })
    const openInApp = page.getByRole("link", { name: "Open in Cognia" })
    const unlock = page.getByRole("button", { name: "Unlock" })
    await expect(page.getByText(/Unlocking uses the link’s single view/)).toBeVisible()
    await expect(openInApp).toBeVisible()
    expect(claims).toHaveLength(0)
    await input.fill("wrong")
    await unlock.click()
    await expect(page.getByText(/passphrase didn.t work/i)).toBeVisible()
    await expect(openInApp).toHaveCount(0)
    await input.fill(passphrase)
    await unlock.click()
    await expect(page.getByText(SHARE_TEXT)).toBeVisible()
    await expect(openInApp).toHaveCount(0)
    expect(legacyReads).toHaveLength(0)
    expect(claims).toHaveLength(2)
    expect(new Set(claims).size).toBe(1)
  })

  test("@smoke @critical reads the link in a fresh browser without creating an account", async ({
    page,
  }, testInfo) => {
    const { envelope, encodedKey } = await encryptedFixture()
    const requestedUrls = await serveEnvelopeReads(page, envelope)

    await page.goto(`/share/view?c=${SHARE_CODE}#k=${encodedKey}`, {
      waitUntil: "domcontentloaded",
    })

    await expect(page.getByText(SHARE_TEXT)).toBeVisible({ timeout: 30_000 })
    const visible = await page.evaluate(() => ({
      build: document.querySelector<HTMLMetaElement>('meta[name="cognia-build"]')?.content,
      bodyVisibleMs: performance.now(),
    }))
    await testInfo.attach("public-share-body", {
      body: JSON.stringify(visible),
      contentType: "application/json",
    })
    await expect(page).toHaveTitle("E2E Public Share · cognia")
    await expect(page.getByRole("heading", { name: "Create local account" })).toHaveCount(0)
    await expect(page.getByRole("button", { name: "Create account" })).toHaveCount(0)

    // Still on the link, key and all: no hand-off to onboarding.
    const location = new URL(page.url())
    expect(location.pathname).toMatch(/^\/share\/view(?:\/|\.html)?$/)
    expect(location.searchParams.get("c")).toBe(SHARE_CODE)
    expect(location.hash).toBe(`#k=${encodedKey}`)

    expect(requestedUrls.length).toBeGreaterThan(0)
    for (const url of requestedUrls) {
      expect(new URL(url).hash).toBe("")
      expect(url).not.toContain(encodedKey)
    }
  })

  test("@critical renders as a guest: no account, no app database, one read", async ({ page }) => {
    const { envelope, encodedKey } = await encryptedFixture()
    const requestedUrls = await serveEnvelopeReads(page, envelope)

    await page.goto(`/share/view?c=${SHARE_CODE}#k=${encodedKey}`, {
      waitUntil: "domcontentloaded",
    })

    await expect(page.getByTestId("share-view-root")).toHaveAttribute(
      "data-share-view-mode",
      "public",
      { timeout: 30_000 }
    )
    await expect(page.getByText(SHARE_TEXT)).toBeVisible()

    // Each read counts a view, so a gate that switched shells after the first
    // fetch would spend a burn-after-read link on a re-render.
    expect(requestedUrls).toHaveLength(1)

    // The guest reads from the build-time endpoint, never the settings row: no
    // account database was opened, and neither was the legacy one `getDb()`
    // falls back to when no account is selected.
    const databases = await databaseNames(page)
    expect(databases).not.toContain("cognia-claude")
    expect(
      databases.filter(
        (name) => name.startsWith("cognia-account-") && name !== "cognia-account-registry"
      )
    ).toEqual([])
  })

  test("offers a guest no library to import into", async ({ page }) => {
    const key = generateShareKey()
    const template: SharePayload = {
      kind: "chat-template",
      mime: "application/json",
      encoding: "utf8",
      title: "E2E Shared Template",
      data: JSON.stringify({
        kind: "chat-template",
        name: "E2E shared template",
        body: "Summarise {{topic}} in three bullets.",
        params: [{ id: "topic", label: "Topic", required: true, kind: "string" }],
      }),
    }
    await serveEnvelopeReads(page, await encryptSharePayload(template, key))

    await page.goto(`/share/view?c=${SHARE_CODE}#k=${encodeShareKey(key)}`, {
      waitUntil: "domcontentloaded",
    })

    await expect(page.getByTestId("share-chat-template")).toBeVisible({ timeout: 30_000 })
    await expect(page.getByTestId("share-add-to-library")).toHaveCount(0)
  })
})

// The static performance job enables caching for /_next/static/ in serve-out.mjs.
// Register the benchmark only in that lane, before Playwright shards the suite.
if (process.env.PLAYWRIGHT_PERF_CACHE === "1") {
  test("@perf public share cold and warm visits", measurePublicShareVisits)
}

// Stub only the envelope API in the document. Playwright routing disables
// the HTTP cache, which would turn every warm visit into another cold load.
async function measurePublicShareVisits({ page }: { page: Page }) {
  const { envelope, encodedKey } = await encryptedFixture()
  await page.addInitScript(
    ({ path, envelope, marker }) => {
      new MutationObserver((_, observer) => {
        if (!document.body?.textContent?.includes(marker)) return
        performance.mark("share-text")
        observer.disconnect()
      }).observe(document, { childList: true, subtree: true })
      const fetch = window.fetch.bind(window)
      window.fetch = (input, init) => {
        const url = new URL(input instanceof Request ? input.url : input, location.href)
        if (url.pathname === path) {
          performance.mark("share-read")
          return Promise.resolve(Response.json({ envelope }))
        }
        if (url.pathname === path + "/metadata") {
          return Promise.resolve(Response.json({ passphrase: false, burnAfterRead: false }))
        }
        return fetch(input, init)
      }
    },
    { path: `/v1/share/${SHARE_CODE}`, envelope, marker: SHARE_TEXT }
  )
  const samples = []
  for (let visit = 0; visit < 4; visit++) {
    if (visit) await page.goto("about:blank")
    await page.goto(`/share/view?c=${SHARE_CODE}#k=${encodedKey}`, {
      waitUntil: "domcontentloaded",
    })
    await expect(page.getByText(SHARE_TEXT)).toBeVisible({ timeout: 30_000 })
    samples.push(
      await page.evaluate(async () => {
        const visibleMs = performance.now()
        const tasks: number[] = []
        const observer = new PerformanceObserver((list) =>
          tasks.push(...list.getEntries().map((e) => e.duration))
        )
        observer.observe({ type: "longtask", buffered: true })
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
        )
        tasks.push(...observer.takeRecords().map((e) => e.duration))
        observer.disconnect()
        const resources = performance.getEntriesByType("resource") as PerformanceResourceTiming[]
        const scripts = resources.filter((r) => new URL(r.name).pathname.endsWith(".js"))
        const memory = (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory
        return {
          scenario: "encrypted-share-v1",
          title: document.title,
          build: document.querySelector<HTMLMetaElement>('meta[name="cognia-build"]')?.content,
          visibleMs,
          readToTextMs: performance.measure("share-read-to-text", "share-read", "share-text")
            .duration,
          readCount: performance.getEntriesByName("share-read").length,
          resourceCount: resources.length,
          heapBytes: memory?.usedJSHeapSize ?? null,
          worstTaskMs: PerformanceObserver.supportedEntryTypes.includes("longtask")
            ? Math.max(0, ...tasks)
            : null,
          jsCount: scripts.length,
          jsTransfer: scripts.reduce((n, r) => n + r.transferSize, 0),
          flightBytes: resources
            .filter((r) => new URL(r.name).pathname.endsWith(".txt"))
            .reduce((n, r) => n + r.decodedBodySize, 0),
        }
      })
    )
  }
  await test.info().attach("public-share-visits", {
    body: JSON.stringify(samples),
    contentType: "application/json",
  })
  expect(samples[0].build).toBeTruthy()
  expect(samples[0].jsTransfer).toBeGreaterThan(0)
  for (const sample of samples) {
    expect(sample.title).toBe("E2E Public Share · cognia")
    expect(sample.readCount).toBe(1)
    expect(sample.readToTextMs).toBeGreaterThanOrEqual(0)
  }
  for (const sample of samples.slice(1)) {
    expect(sample.build).toBe(samples[0].build)
    expect(sample.jsCount).toBeGreaterThan(0)
    expect(sample.jsTransfer).toBeLessThan(samples[0].jsTransfer)
  }
}
