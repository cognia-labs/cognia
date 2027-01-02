import { expect, test, type Page } from "@/tests/e2e/fixtures/test"
import {
  createMockCompanionServer,
  MOCK_COMPANION_HOST_ID,
  MOCK_OWNER_INVITATION_PREFIX,
  type MockCompanionServer,
} from "./mock-v2-server"
import { createOwnerPairPayload } from "./companion-fixture"
import { injectCapacitor, waitForAppListeners, type CapacitorAppWindow } from "../helpers/inject-capacitor"
import { bootstrapCogniaMobile } from "../helpers/db-reset"

let server: MockCompanionServer

test.beforeAll(async () => {
  server = createMockCompanionServer()
  await server.start(0)
})

test.afterAll(async () => {
  await server.stop()
})

test.beforeEach(() => {
  server.reset()
})

test("discovery is public but the Host manifest requires device proof", async ({ request }) => {
  const health = await request.get(`${server.baseUrl}/healthz`)
  expect(health.status()).toBe(200)
  expect(await health.json()).toMatchObject({
    server_id: MOCK_COMPANION_HOST_ID,
    advertised_port: server.port,
  })
  const manifest = await request.post(`${server.baseUrl}/api/_rpc/host_feature_manifest`, {
    data: {},
  })
  expect(manifest.status()).toBe(401)
  expect(server.rpcCalls).toHaveLength(0)
})

test.describe("mobile pair flow — cgnp3 + DPoP round-trip", () => {
  async function preparePhone(page: Page, entry: "/" | "/pair") {
    await page.goto("/onboarding")
    await injectCapacitor(page, { pushToken: "e2e-pairing-push-token" })
    await bootstrapCogniaMobile(page, "paired", {}, entry)
  }

  test("discovery opens manual pairing and the Back button returns to discovery", async ({
    page,
  }) => {
    await preparePhone(page, "/pair")
    await expect(page.getByTestId("pair-onboarding")).toBeVisible()
    await expect(page.getByTestId("pair-stepper")).toBeVisible()
    await expect(page.getByTestId("pair-discover-step")).toBeVisible()
    await expect(page.getByTestId("pair-onboarding")).toHaveAttribute("data-step", "discover")
    await page.getByTestId("pair-discover-skip").click()
    await expect(page.getByTestId("pair-pair-step")).toBeVisible()
    await expect(page.getByTestId("pair-scan-qr")).toBeVisible()
    await expect(page.getByTestId("pair-payload")).toBeVisible()
    await expect(page.getByTestId("pair-submit")).toBeVisible()
    await expect(page.getByTestId("pair-onboarding")).toHaveAttribute("data-step", "pair")
    await page.getByTestId("pair-back-to-discover").click()
    await expect(page.getByTestId("pair-discover-step")).toBeVisible()
    await expect(page.getByTestId("pair-onboarding")).toHaveAttribute("data-step", "discover")
  })

  test("rejects an invalid baseUrl with a recoverable error", async ({ page }) => {
    await preparePhone(page, "/pair")
    await page.getByTestId("pair-discover-skip").click()
    await page.getByTestId("pair-payload").fill(createOwnerPairPayload("not-a-url"))
    await page.getByTestId("pair-submit").click()
    await expect(page.getByTestId("pair-error")).toBeVisible()
  })

  test(
    "@smoke @critical happy path pairs and persists the device config",
    { annotation: { type: "playground-case", description: "mobile-pair.complete" } },
    async ({ page, browserName }) => {
      server.setPairScenario({ kind: "ok", serverVersion: "9.9.9" })
      const pairPayload = createOwnerPairPayload(server.baseUrl)

      await preparePhone(page, "/pair")
      await page.getByTestId("pair-discover-skip").click()
      await page.getByTestId("pair-payload").fill(pairPayload)

      // The pairing route can render before the seeded account has activated.
      // Require the local owner scope before submitting a remote invitation.
      await expect
        .poll(() =>
          page.evaluate(async () => (await window.__cogniaE2ECompanion?.runtime())?.accountId)
        )
        .toBe("acct_e2e_seed_account")

      await page.getByTestId("pair-submit").click()
      const payload = await server.waitForRegistration()
      expect(payload.invitation).toMatch(/^e2e-owner-invitation-/)
      expect(payload.displayName.length).toBeGreaterThan(0)
      expect(payload.publicKeyPem).toContain("BEGIN PUBLIC KEY")
      expect(payload.signalingPublicKey).toMatch(/^[A-Za-z0-9_-]{87}$/)

      // PairedStep replaces PairStep when onPaired is called.
      await expect(page.getByTestId("pair-onboarding")).toHaveAttribute("data-step", "paired", {
        timeout: 10_000,
      })

      const persisted = await page.evaluate(() =>
        (
          window as unknown as {
            __cogniaCapMock: { secureStorageSnapshot: () => Record<string, string> }
          }
        ).__cogniaCapMock.secureStorageSnapshot()
      )
      const publicBook = persisted["cognia.companion.hosts.v2"]
      expect(publicBook).toContain(server.baseUrl)
      expect(publicBook).toContain("9.9.9")
      expect(publicBook).not.toContain('"d"')
      expect(Object.values(JSON.parse(publicBook).hosts)).toEqual([
        expect.objectContaining({
          accountNamespace: "acct_e2e_seed_account",
          tenantId: "local_acct_a",
          hostId: MOCK_COMPANION_HOST_ID,
        }),
      ])
      expect(server.rpcCalls.some((call) => call.command === "host_feature_manifest")).toBe(true)
      await expect
        .poll(() => server.rpcCalls)
        .toContainEqual(
          expect.objectContaining({
            command: "register_push_token",
            body: {
              token: "e2e-pairing-push-token",
              provider: browserName === "webkit" ? "apns" : "fcm",
              device_locale: "en",
            },
          })
        )
      const privateEntries = Object.entries(persisted).filter(([key]) =>
        key.includes("private-jwk")
      )
      expect(privateEntries).toHaveLength(2)
      expect(privateEntries.every(([, value]) => JSON.parse(value).d)).toBe(true)
    }
  )

  test("@critical a cold launch opens the invitation before unpaired navigation", async ({ page }) => {
    await preparePhone(page, "/pair")
    await expect(page.getByTestId("pair-discover-step")).toBeVisible()
    const invitation = `${MOCK_OWNER_INVITATION_PREFIX}${crypto.randomUUID()}`
    const payload = createOwnerPairPayload(server.baseUrl, { invitation })
    await page.evaluate(
      (link) => (window as unknown as CapacitorAppWindow).__cogniaCapMock.setLaunchUrl(link),
      `cognia://pair?payload=${encodeURIComponent(payload)}`
    )
    await page.goto("/", { waitUntil: "domcontentloaded" })
    await expect(page.getByTestId("pair-onboarding")).toHaveAttribute("data-step", "paired")
    await expect(page).toHaveURL(/\/pair\/?$/)
    await expect(page.getByTestId("pair-health-card")).toHaveAttribute("data-health", "live")
    expect(server.registrationAttempts.map((attempt) => attempt.invitation)).toEqual([invitation])
  })

  test("@critical an app link redeems one invitation, clears it and stays paired on reload", async ({
    page,
  }) => {
    await preparePhone(page, "/")
    await expect(page.getByTestId("pair-discover-step")).toBeVisible()
    await waitForAppListeners(page)
    const invitation = `${MOCK_OWNER_INVITATION_PREFIX}${crypto.randomUUID()}`
    const payload = createOwnerPairPayload(server.baseUrl, { invitation })
    const openInvite = () =>
      page.evaluate(
        (link) => (window as unknown as CapacitorAppWindow).__cogniaCapMock.pushAppUrlOpen(link),
        `cognia://pair?payload=${encodeURIComponent(payload)}`
      )
    await openInvite()
    const pairing = page.getByTestId("pair-onboarding")
    await expect(pairing).toHaveAttribute("data-step", "paired")
    await expect(page).toHaveURL(/\/pair\/?$/)
    expect(server.registrationAttempts.map((attempt) => attempt.invitation)).toEqual([invitation])
    await Promise.all([
      page.waitForEvent("framenavigated", (frame) => frame === page.mainFrame()),
      openInvite(),
    ])
    await expect
      .poll(() => page.evaluate(() => !location.search && !location.hash))
      .toBe(true)
    await expect(pairing).toHaveAttribute("data-step", "paired")
    await page.reload()
    await expect(pairing).toHaveAttribute("data-step", "paired")
    await expect(page.getByTestId("pair-health-card")).toHaveAttribute("data-health", "live")
    expect(server.registrationAttempts).toHaveLength(1)
  })

  test("an incompatible Host protocol cannot complete activation", async ({ page }) => {
    server.setHostProtocol({ min: 99, max: 99 })
    await preparePhone(page, "/pair")
    await page.getByTestId("pair-discover-skip").click()
    await page.getByTestId("pair-payload").fill(createOwnerPairPayload(server.baseUrl))
    await page.getByTestId("pair-submit").click()
    await server.waitForRegistration()
    await expect(page.getByTestId("pair-error")).toBeVisible()
    await expect(page.getByTestId("pair-onboarding")).toHaveAttribute("data-step", "pair")
    expect(server.rpcCalls.some((call) => call.command === "host_feature_manifest")).toBe(true)
  })

  test(
    "expired Owner invitation: server returns 401 and leaves no paired target",
    { annotation: { type: "playground-case", description: "mobile-pair.expired-invite" } },
    async ({ page }) => {
      server.setPairScenario({
        kind: "expired",
        status: 401,
        message: "Pair JWT has expired.",
      })

      await preparePhone(page, "/pair")
      await page.getByTestId("pair-discover-skip").click()
      await page.getByTestId("pair-payload").fill(createOwnerPairPayload(server.baseUrl))
      await page.getByTestId("pair-submit").click()

      await expect(page.getByTestId("pair-error")).toBeVisible({ timeout: 5_000 })
      await expect(page.getByTestId("pair-onboarding")).toHaveAttribute("data-step", "pair")

      const persisted = await page.evaluate(() =>
        (
          window as unknown as {
            __cogniaCapMock: { secureStorageSnapshot: () => Record<string, string> }
          }
        ).__cogniaCapMock.secureStorageSnapshot()
      )
      expect(persisted["cognia.companion.hosts.v2"]).toBeUndefined()
    }
  )

  test("Host mismatch is rejected before device registration", async ({ page }) => {
    await preparePhone(page, "/pair")
    await page.getByTestId("pair-discover-skip").click()
    await page
      .getByTestId("pair-payload")
      .fill(createOwnerPairPayload(server.baseUrl, { hostId: `${MOCK_COMPANION_HOST_ID}-other` }))

    await page.getByTestId("pair-submit").click()
    await expect(page.getByTestId("pair-error")).toBeVisible({ timeout: 5_000 })
    expect(server.registrationAttempts).toHaveLength(0)
  })

  test("server unreachable: connection drops, recoverable error appears", async ({ page }) => {
    server.setPairScenario({ kind: "unreachable" })

    await preparePhone(page, "/pair")
    await page.getByTestId("pair-discover-skip").click()
    await page.getByTestId("pair-payload").fill(createOwnerPairPayload(server.baseUrl))
    await page.getByTestId("pair-submit").click()

    await expect(page.getByTestId("pair-error")).toBeVisible({ timeout: 8_000 })
    await expect(page.getByTestId("pair-onboarding")).toHaveAttribute("data-step", "pair")
    await expect(page.getByTestId("pair-error-next-step")).toBeVisible()
    const startOver = page.getByRole("button", { name: "Replace", exact: true })
    await expect(startOver).toBeVisible()
    await startOver.click()
    await expect(page.getByTestId("pair-payload")).toHaveValue("")
    server.setPairScenario({ kind: "ok" })
    await page.getByTestId("pair-payload").fill(createOwnerPairPayload(server.baseUrl))
    await page.getByTestId("pair-submit").click()
    await expect(page.getByTestId("pair-onboarding")).toHaveAttribute("data-step", "paired")
    await expect(page.getByTestId("pair-error")).toHaveCount(0)
  })
})
