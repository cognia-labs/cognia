/**
 * E2E: connection state badge + biometric-guarded sign-out.
 *
 * Pre-seeds a paired CompanionConfig so PairOnboardingClient renders
 * PairedStep immediately, then drives the biometric guard to verify both
 * the success path (clear config → onAfterSignOut → discover step) and
 * the failure path (biometric rejects → config preserved).
 */

import { E2E_ACCOUNT_ID } from "@/lib/accounts/dev-auto-unlock"
import { encryptedRuntimeTargetDatabaseName } from "@/lib/runtime/target-registry"
import { expect, test, type Page } from "@/tests/e2e/fixtures/test"
import { createMockCompanionServer, type MockCompanionServer } from "./mock-v2-server"
import {
  companionConfigSecureStorage,
  mockV2BaseUrl,
  provisionMockCompanionConfig,
  serveCompanionEvents,
  waitForPairedHost,
} from "./companion-fixture"
import { injectCapacitor } from "../helpers/inject-capacitor"
import { bootstrapCogniaMobile, waitForTestGlobals } from "../helpers/db-reset"

let server: MockCompanionServer
const COMPANION_BOOK_KEY = "cognia.companion.hosts.v2"

async function credentials(page: Page) {
  return page.evaluate((key) => {
    const mock = (
      window as unknown as {
        __cogniaCapMock: { secureStorageSnapshot(): Record<string, string> }
      }
    ).__cogniaCapMock
    const stored = mock.secureStorageSnapshot()
    const book = stored[key]
    const hosts: Record<string, { hostId: string }> = book ? JSON.parse(book).hosts : {}
    return {
      saved: Boolean(book),
      hosts: Object.values(hosts)
        .map(({ hostId }) => hostId)
        .sort(),
      privateKeys: Object.keys(stored).filter((name) => name.endsWith(":device-private-jwk"))
        .length,
    }
  }, COMPANION_BOOK_KEY)
}

function revocations(page: Page) {
  const deleted: string[] = []
  page.on("response", (response) => {
    if (response.request().method() === "DELETE" && response.url().includes("/api/devices/")) {
      deleted.push(`${response.status()} ${response.url()}`)
    }
  })
  return deleted
}

async function expectActiveHost(page: Page, id: string, deviceId: string, baseUrl: string) {
  await expect
    .poll(() => page.evaluate(() => window.__cogniaE2ECompanion?.runtime()))
    .toMatchObject({
      accountId: E2E_ACCOUNT_ID,
      targetId: id,
      databaseName: encryptedRuntimeTargetDatabaseName(E2E_ACCOUNT_ID, id),
      deviceId,
      baseUrl,
    })
}

async function startPhone(page: Page, withAlternatives = false) {
  const primary = {
    ...(await provisionMockCompanionConfig(server.baseUrl, undefined, withAlternatives ? {} : undefined)),
    targetId: "studio",
    hostName: "Studio",
  }
  const alternatives = withAlternatives
    ? [
        {
          ...(await provisionMockCompanionConfig(server.baseUrl)),
          targetId: "home",
          hostName: "Home",
        },
        {
          ...(await provisionMockCompanionConfig(mockV2BaseUrl(), undefined, {})),
          targetId: "office",
          hostName: "Office",
        },
      ]
    : []
  await page.goto("/onboarding")
  await injectCapacitor(page, {
    biometricAvailable: true,
    secureStorage: companionConfigSecureStorage(primary, ...alternatives),
  })
  await bootstrapCogniaMobile(page, "paired", {}, withAlternatives ? "/" : "/pair")
  await waitForPairedHost(page)
  await expectActiveHost(page, primary.targetId, primary.deviceId, primary.baseUrl)
  return { primary, alternatives }
}

test.beforeAll(async () => {
  server = createMockCompanionServer()
  await server.start(0)
})

test.afterAll(async () => {
  await server.stop()
})

test.beforeEach(() => {
  server.reset()
  server.setStatusResponse("ok")
})

test.describe("mobile — paired step + connection state", () => {
  let events: Awaited<ReturnType<typeof serveCompanionEvents>>

  test.beforeEach(async ({ page }) => {
    events = await serveCompanionEvents(page, server.baseUrl)
    await startPhone(page)
    await expect.poll(events.streamsReady).toBeGreaterThan(0)
    await expect(page.getByTestId("pair-paired-step")).toBeVisible({ timeout: 10_000 })
  })

  test("seeded paired config renders the connection health card with badge", async ({ page }) => {
    await expect(page.getByTestId("pair-onboarding")).toHaveAttribute("data-step", "paired", {
      timeout: 10_000,
    })
    await expect(page.getByTestId("pair-health-card")).toBeVisible()
    await expect(page.getByTestId("pair-health-card")).toHaveAttribute("data-health", "live")
  })

  test("@critical Refresh reports the failed Host probe and then recovers on a new successful RPC", async ({
    page,
  }) => {
    const card = page.getByTestId("pair-health-card")
    await expect(card).toHaveAttribute("data-health", "live")
    const command = "claude_sidecar_status"
    const probe = async (result: "ok" | "offline") => {
      server.setStatusResponse(result)
      const [response] = await Promise.all([
        page.waitForResponse(
          (res) =>
            res.url() === `${server.baseUrl}/api/_rpc/${command}` &&
            res.request().method() === "POST"
        ),
        page.getByTestId("pair-refresh").click(),
      ])
      expect(response.status()).toBe(result === "ok" ? 200 : 503)
      await expect(card).toHaveAttribute("data-health", result === "ok" ? "live" : "offline", {
        timeout: 10_000,
      })
    }
    await probe("offline")
    const before = server.rpcCalls.length
    await probe("ok")
    expect(server.rpcCalls.slice(before).map((call) => call.command)).toContain(command)
  })

  test("biometric-guarded sign-out succeeds: storage cleared, discover step returns", async ({
    page,
  }) => {
    const deleted = revocations(page)
    await page.getByTestId("pair-signout").click()

    // After sign-out the coordinator flips to the discover step.
    await expect(page.getByTestId("pair-onboarding")).toHaveAttribute("data-step", "discover", {
      timeout: 10_000,
    })
    expect(deleted).toHaveLength(1)
    expect(deleted[0]).toContain(`200 ${server.baseUrl}/api/devices/`)
    expect(await credentials(page)).toEqual({ saved: false, hosts: [], privateKeys: 0 })
    await page.reload()
    await expect(page.getByTestId("pair-discover-step")).toBeVisible()
    expect(await credentials(page)).toEqual({ saved: false, hosts: [], privateKeys: 0 })
  })

  test("biometric-guarded sign-out blocked: error surfaces, storage preserved", async ({
    page,
  }) => {
    const deleted = revocations(page)
    // Keep biometrics available but fail verification so the guard blocks
    // instead of taking its intentional unavailable-device fallthrough.
    await page.evaluate(() => {
      ;(
        window as unknown as { __cogniaCapMock: { setBiometricVerify: (v: boolean) => void } }
      ).__cogniaCapMock.setBiometricVerify(false)
    })

    await page.getByTestId("pair-signout").click()

    await expect(page.getByTestId("pair-signout-error")).toBeVisible()
    await expect(page.getByTestId("pair-onboarding")).toHaveAttribute("data-step", "paired")
    expect(await credentials(page)).toEqual({ saved: true, hosts: ["studio"], privateKeys: 1 })
    const beforeReload = events.streamsReady()
    await page.reload()
    await expect(page.getByTestId("pair-onboarding")).toHaveAttribute("data-step", "paired")
    await expect.poll(events.streamsReady).toBeGreaterThan(beforeReload)
    await expect(page.getByTestId("pair-health-card")).toHaveAttribute("data-health", "live")
    expect(await credentials(page)).toEqual({ saved: true, hosts: ["studio"], privateKeys: 1 })
    expect(deleted).toEqual([])
  })
})

test("@critical recovering an offline Host switches to Office without disconnecting Studio", async ({
  page,
}) => {
  const { primary, alternatives } = await startPhone(page, true)
  const office = alternatives[1]
  const database = () =>
    page.evaluate(async () => (await window.__cogniaE2ECompanion?.runtime())?.databaseName)
  const studioDatabase = await database()
  expect(studioDatabase).toContain("-target-")
  const revoked: string[] = []
  page.on("request", (request) => {
    if (request.method() === "DELETE" && request.url().includes("/api/devices/")) {
      revoked.push(request.url())
    }
  })
  await page.route(`${primary.baseUrl}/**`, (route) => route.abort("connectionrefused"))
  await page.goto("/remote-sessions", { waitUntil: "domcontentloaded" })
  await waitForTestGlobals(page, 30_000)
  const blocked = page.getByTestId("surface-unavailable")
  const settings = blocked.getByRole("link", { name: "Connection settings" })
  await expect(settings).toHaveAttribute("href", "/pair?mode=recover&state=offline")
  await settings.click()
  await expect(page).toHaveURL(
    (url) => url.pathname === "/pair" && url.searchParams.get("mode") === "recover"
  )
  await expect(page.getByTestId("pair-onboarding")).toHaveAttribute("data-mode", "recover")
  const recovery = page.getByTestId("pair-recovery-context")
  await expect(recovery).toContainText("Host is offline")
  const status = page.getByTestId("pair-status")
  await expect(status).toContainText(primary.deviceId)
  await expectActiveHost(page, primary.targetId, primary.deviceId, primary.baseUrl)
  const answered = new Set<string>()
  const rpc = `${office.baseUrl}/api/_rpc/`
  page.on("response", (response) => {
    if (
      response.request().method() === "POST" &&
      response.url().startsWith(rpc) &&
      response.status() === 200
    ) {
      answered.add(response.url().slice(rpc.length))
    }
  })
  await recovery.getByRole("button", { name: "Switch to Office" }).click()
  await expect(status).toContainText(office.deviceId)
  await expectActiveHost(page, office.targetId, office.deviceId, office.baseUrl)
  await expect
    .poll(() => [...answered])
    .toEqual(expect.arrayContaining(["host_feature_manifest", "sync_pull"]))
  await expect(page).toHaveURL(/\/pair\/?$/)
  await expect(recovery).toHaveCount(0)
  const officeDatabase = await database()
  expect(officeDatabase).toContain("-target-")
  expect(officeDatabase).not.toEqual(studioDatabase)
  await page.reload()
  await expect(status).toContainText(office.deviceId)
  await expect(recovery).toHaveCount(0)
  await expectActiveHost(page, office.targetId, office.deviceId, office.baseUrl)
  expect(await database()).toBe(officeDatabase)
  expect(
    await page.evaluate(async () => (await indexedDB.databases()).map((db) => db.name))
  ).toContain(studioDatabase)
  expect(revoked).toEqual([])
  expect(await credentials(page)).toEqual({
    saved: true,
    hosts: ["home", "office", "studio"],
    privateKeys: 3,
  })
})

test("@critical switching paired servers from Me preserves both Hosts' plugin grants", async ({
  page,
}) => {
  const { primary, alternatives } = await startPhone(page, true)
  const office = alternatives[1]
  const deleted = revocations(page)
  const grantChanges = { grants: 0, revocations: 0 }
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname
    if (path === "/api/_rpc/plugin_permission_grant") grantChanges.grants++
    if (path === "/api/_rpc/plugin_permission_revoke") grantChanges.revocations++
  })

  await page.getByRole("tab", { name: "Me", exact: true }).click()
  const sheet = page.getByRole("dialog", { name: "Paired desktops" })
  for (const [from, to] of [
    [primary, office],
    [office, primary],
  ]) {
    await page.getByRole("button", { name: /^Connection: / }).click()
    await page.getByRole("menuitem", { name: "Switch paired server" }).click()
    await expect(sheet.getByRole("button", { name: new RegExp(`^${from.hostName}`) })).toBeDisabled()
    const destination = sheet.getByRole("button", { name: new RegExp(`^${to.hostName}`) })
    await expect(destination).toBeEnabled()
    await Promise.all([
      page.waitForResponse(
        (response) => response.url() === `${to.baseUrl}/api/_rpc/sync_pull` && response.ok()
      ),
      destination.click(),
    ])
    await expect(sheet).toBeHidden()
    await expectActiveHost(page, to.targetId, to.deviceId, to.baseUrl)
    await expect(page.getByRole("button", { name: `Disconnect ${to.hostName}` })).toBeVisible()
  }
  expect(grantChanges).toEqual({ grants: 0, revocations: 0 })
  expect(deleted).toEqual([])
  expect(await credentials(page)).toEqual({
    saved: true,
    hosts: ["home", "office", "studio"],
    privateKeys: 3,
  })
})

test("@critical disconnecting from Me keeps the pairing on cancel and activates the chosen replacement Host on confirmation", async ({
  page,
}) => {
  const { primary, alternatives } = await startPhone(page, true)
  const office = alternatives[1]
  const primaryDatabase = await page.evaluate(
    async () => (await window.__cogniaE2ECompanion?.runtime())?.databaseName
  )
  expect(primaryDatabase).toContain("-target-")
  const deleted = revocations(page)
  await page.getByRole("tab", { name: "Me", exact: true }).click()
  const disconnect = page.getByRole("button", { name: "Disconnect Studio", exact: true })
  const dialog = page.getByRole("alertdialog", { name: "Disconnect Studio?" })
  await disconnect.click()
  await expect(dialog.getByRole("radio", { name: "Home" })).toBeChecked()
  await dialog.getByRole("radio", { name: "Office" }).click()
  await dialog.getByRole("button", { name: "Cancel" }).click()
  await expect(dialog).toBeHidden()
  expect(deleted).toEqual([])
  expect(await credentials(page)).toEqual({
    saved: true,
    hosts: ["home", "office", "studio"],
    privateKeys: 3,
  })
  await expectActiveHost(page, primary.targetId, primary.deviceId, primary.baseUrl)

  await disconnect.click()
  await expect(dialog.getByRole("radio", { name: "Home" })).toBeChecked()
  await dialog.getByRole("radio", { name: "Office" }).click()
  await expect(dialog.getByRole("radio", { name: "Office" })).toBeChecked()
  await dialog.getByRole("button", { name: "Disconnect", exact: true }).click()
  await expect(dialog).toBeHidden()
  await expect(page).toHaveURL((url) => url.pathname === "/")
  await expectActiveHost(page, office.targetId, office.deviceId, office.baseUrl)
  expect(
    await page.evaluate(async () => (await indexedDB.databases()).map((db) => db.name))
  ).not.toContain(primaryDatabase)
  expect(deleted).toEqual([`200 ${primary.baseUrl}/api/devices/${primary.deviceId}`])
  expect(await credentials(page)).toEqual({
    saved: true,
    hosts: ["home", "office"],
    privateKeys: 2,
  })
  await page.reload()
  await expectActiveHost(page, office.targetId, office.deviceId, office.baseUrl)
})
