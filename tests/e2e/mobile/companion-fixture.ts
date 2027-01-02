import { createHash, randomUUID, webcrypto } from "node:crypto"

import { expect, type Locator, type Page, type WebSocketRoute } from "@playwright/test"

import { encodePairPayload } from "../../../lib/qr/pair-payload"
import type { CompanionHostRecord } from "@/lib/companion/credential-book/types"
import type { MobileOutboundCommand } from "../../../lib/db/mobile-outbound-types"
import type { CompanionConfig } from "../../../lib/tauri/companion-storage"
import { bootstrapCogniaMobile, readDexieRow, waitForMobileHost } from "../helpers/db-reset"
import { injectCapacitor, type InjectCapacitorOptions } from "../helpers/inject-capacitor"
import {
  MOCK_COMPANION_HOST_ID,
  MOCK_COMPANION_TENANT_ID,
  MOCK_OWNER_INVITATION_PREFIX,
  type MockMirror,
  type RpcCapture,
} from "./mock-v2-server"

const E2E_LOCAL_ACCOUNT_ID = "acct_e2e_seed_account"

export async function openPairDiscovery(
  page: Page,
  options: Pick<InjectCapacitorOptions, "mdnsResults" | "barcodeResult">
) {
  await page.goto("/onboarding")
  await injectCapacitor(page, options)
  await bootstrapCogniaMobile(page, "paired", {}, "/pair")
  await expect(page.getByTestId("pair-discover-step")).toBeVisible()
  await expect
    .poll(() =>
      page.evaluate(async () => (await window.__cogniaE2ECompanion?.runtime())?.accountId)
    )
    .toBe(E2E_LOCAL_ACCOUNT_ID)
}

export async function pairWithMockHost(action: Locator) {
  const page = action.page()
  const baseUrl = mockV2BaseUrl()
  const [registration] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        response.url() === `${baseUrl}/api/auth/device/register`
    ),
    action.click(),
  ])
  expect(registration.ok()).toBe(true)
  const { deviceId } = await registration.json()
  expect(deviceId).toBeTruthy()
  await expect(page.getByTestId("pair-onboarding")).toHaveAttribute("data-step", "paired", {
    timeout: 15_000,
  })
  await waitForPairedHost(page)
  await expect
    .poll(() => page.evaluate(() => window.__cogniaE2ECompanion?.runtime()))
    .toMatchObject({ targetId: MOCK_COMPANION_HOST_ID, deviceId, baseUrl })
}

/**
 * Wait until the phone reads the paired Host's own database. A row written
 * before that lands in another one, and a command queued before it is not sent.
 */
export async function waitForPairedHost(page: Page): Promise<void> {
  await waitForMobileHost(page, MOCK_COMPANION_HOST_ID)
}

export async function serveCompanionEvents(
  page: Page,
  baseUrl: string,
  { roomAck = "accept" }: { roomAck?: "accept" | "hold" | "reject" } = {}
) {
  let messages: WebSocketRoute | undefined
  let settlements: WebSocketRoute | undefined
  let rejectedRoom = false
  const delayed = new Map<WebSocketRoute, string[]>()
  let sequence = 0
  let streamsReady = 0
  await page.routeWebSocket(`${baseUrl.replace(/^http/, "ws")}/ws/events*`, async (socket) => {
    const ticket = new URL(socket.url()).searchParams.get("ticket")
    const redeemed = await page.request.post(`${baseUrl}/__control/redeem-ticket`, {
      data: { ticket, path: "/ws/events", audience: "events" },
      timeout: 5_000,
    })
    expect(redeemed.status()).toBe(204)
    const channels = new Set<string>()
    let ready = false
    socket.onMessage((raw) => {
      const frame = JSON.parse(String(raw)) as { type?: string; mode?: string; channels?: string[] }
      if (frame.type === "subscribe") {
        if (frame.mode === "replace") channels.clear()
        for (const channel of frame.channels ?? []) {
          if (frame.mode === "remove") channels.delete(channel)
          else channels.add(channel)
        }
        if (channels.has("claude://message")) messages = socket
        else if (messages === socket) messages = undefined
        const rejected =
          roomAck === "reject" && channels.delete("room://turn-settled")
            ? [{ channel: "room://turn-settled", reason: "unknown_channel" }]
            : []
        if (rejected.length) rejectedRoom = true
        if (channels.has("room://turn-settled")) settlements = socket
        else if (settlements === socket) settlements = undefined
        const ack = JSON.stringify({ type: "subscribed", channels: [...channels], rejected })
        if (roomAck === "hold" && (settlements === socket || delayed.has(socket))) {
          const queue = delayed.get(socket) ?? []
          queue.push(ack)
          delayed.set(socket, queue)
        } else socket.send(ack)
        if (!ready) {
          ready = true
          socket.send(JSON.stringify({ type: "stream_ready", cursor: sequence }))
          streamsReady++
        }
      }
    })
    socket.onClose(() => {
      delayed.delete(socket)
      if (messages === socket) messages = undefined
      if (settlements === socket) settlements = undefined
    })
  })
  return {
    streamsReady: () => streamsReady,
    subscribed: () => !!messages,
    canSettle: () => !!settlements,
    rejectedRoom: () => rejectedRoom,
    releaseRoomAck() {
      roomAck = "accept"
      for (const [socket, queue] of delayed) {
        for (const frame of queue) socket.send(frame)
      }
      delayed.clear()
    },
    settle(settlementId: string, failed: boolean) {
      if (!settlements) throw new Error("The phone did not subscribe to room settlements")
      settlements.send(
        JSON.stringify({
          type: "room://turn-settled",
          seq: ++sequence,
          payload: { settlementId, failed },
          ts_ms: Date.now(),
        })
      )
    },
    sendEvent(payload: Record<string, unknown>) {
      if (!messages) throw new Error("The phone did not subscribe to member events")
      messages.send(
        JSON.stringify({ type: "claude://message", seq: ++sequence, payload, ts_ms: Date.now() })
      )
    },
  }
}

export async function serveBrowserCompanion(page: Page, baseUrl: string) {
  await page.route(`${baseUrl}/api/_rpc/host_feature_manifest`, async (route) => {
    const response = await route.fetch()
    expect(response.ok()).toBe(true)
    const body = await response.json()
    body.result.transportCapabilities = { eventStreamReady: 1 }
    await route.fulfill({ response, json: body })
  })
  return serveCompanionEvents(page, baseUrl)
}

export function mockV2BaseUrl(): string {
  const baseUrl = process.env.E2E_V2_BASE_URL
  if (!baseUrl) throw new Error("The Companion E2E mock was not started")
  return baseUrl
}

export async function bootstrapMirroredPhone(page: Page, mirror: MockMirror, entry?: `/${string}`) {
  const config = await provisionMockCompanionConfig(mockV2BaseUrl(), undefined, mirror)
  await injectCapacitor(page, { secureStorage: companionConfigSecureStorage(config) })
  await page.goto("/onboarding")
  await bootstrapCogniaMobile(page, "paired", {}, entry)
  await waitForPairedHost(page)
}

export async function setPairedPhoneOnline(page: Page, online: boolean) {
  if (online) await page.context().setOffline(false)
  await page.evaluate((connected) => {
    const { __cogniaCapMock } = window as unknown as {
      __cogniaCapMock: {
        setNetwork: (network: { connected: boolean; connectionType: string }) => void
      }
    }
    __cogniaCapMock.setNetwork({ connected, connectionType: connected ? "wifi" : "none" })
  }, online)
  if (!online) await page.context().setOffline(true)
}

export async function openPairedDrafts(page: Page) {
  await openInbox(page)
  await page.getByTestId("mobile-inbox-tab-drafts").click()
  await expect(page.getByTestId("draft-approval-panel")).toBeVisible()
  await page.waitForFunction(() => {
    const { __cogniaCapMock } = window as unknown as {
      __cogniaCapMock: { getNetworkListenerCount: () => number }
    }
    return __cogniaCapMock.getNetworkListenerCount() > 0
  })
}

export async function expectDraftDecision(
  page: Page,
  draftId: string,
  queueId: string,
  action: "approve" | "reject",
  state: "awaiting_host" | "accepted"
) {
  const draft = await readDexieRow(page, { table: "connectorDrafts", key: draftId })
  expect(draft).toMatchObject({
    status: action === "approve" ? "approved" : "rejected",
    relayDecision: { queueId, action, state },
  })
}

export async function hostCalls(): Promise<RpcCapture[]> {
  const response = await fetch(`${mockV2BaseUrl()}/__control/rpc-calls`)
  expect(response.ok).toBe(true)
  return response.json()
}

export async function expectDeliveredCommands(
  page: Page,
  command: MobileOutboundCommand,
  payloads: Record<string, unknown>[]
) {
  const rows = () =>
    page.evaluate(
      async (name) =>
        (await window.__cogniaReadMobileOutbound!()).filter((row) => row.command === name),
      command
    )
  await expect
    .poll(async () => (await rows()).map((row) => row.status))
    .toEqual(payloads.map(() => "sent"))
  const queued = await rows()
  const keys = new Set(queued.map((row) => row.idempotencyKey))
  expect(keys.size).toBe(payloads.length)
  const delivered = (await hostCalls()).filter(
    (call) => call.idempotencyKey && keys.has(call.idempotencyKey)
  )
  expect(delivered).toHaveLength(queued.length)
  for (const row of queued) {
    expect(delivered).toContainEqual({
      command,
      body: expect.objectContaining(row.payload),
      idempotencyKey: row.idempotencyKey,
    })
  }
  expect(queued.map((row) => row.payload)).toEqual(expect.arrayContaining(payloads))
}

/** Create one pending draft the way the app does, so an open list notices it. */
export async function seedConnectorDraft(
  page: Page,
  draft: { adapterId: string; conversationKey: string; content: string }
): Promise<string> {
  return page.evaluate((seed) => window.__cogniaSeedConnectorDraft!(seed), draft)
}

/** Open the Inbox from the chat page. A narrow phone keeps it in the ⋮ menu. */
export async function openInbox(page: Page): Promise<void> {
  await page.getByTestId("mobile-actions-trigger").click()
  await page.getByTestId("mobile-action-inbox").click()
  await expect(page.getByTestId("mobile-inbox-body")).toBeVisible()
}

export function createOwnerPairPayload(
  baseUrl: string,
  overrides: { hostId?: string; invitation?: string; expiresAt?: number } = {}
): string {
  return encodePairPayload({
    baseUrl,
    hostId: overrides.hostId ?? MOCK_COMPANION_HOST_ID,
    tenantId: MOCK_COMPANION_TENANT_ID,
    mode: "owner-invitation",
    invitation: overrides.invitation ?? `${MOCK_OWNER_INVITATION_PREFIX}${randomUUID()}`,
    expiresAt: overrides.expiresAt ?? Date.now() + 60_000,
    serverVersion: "1.0.0-e2e",
    fingerprint: "",
  })
}

/**
 * Provision a canonical P-256 device directly through the mock's test-control
 * plane. Pairing specs use the public challenge/register flow; unrelated UI
 * specs use this helper to avoid repeating pairing as setup while retaining
 * the same DPoP token behavior on every public request.
 */
export async function provisionMockCompanionConfig(
  baseUrl: string,
  deviceId = `e2e-device-${randomUUID()}`,
  mirror?: MockMirror
): Promise<CompanionConfig> {
  const pair = (await webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair
  const [devicePrivateKeyJwk, spki] = await Promise.all([
    webcrypto.subtle.exportKey("jwk", pair.privateKey),
    webcrypto.subtle.exportKey("spki", pair.publicKey),
  ])
  const publicKeyPem = spkiToPem(spki)
  const response = await fetch(`${baseUrl}/__control/devices`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      tenantId: MOCK_COMPANION_TENANT_ID,
      deviceId,
      publicKeyPem,
      mirror,
    }),
  })
  if (!response.ok) {
    throw new Error(`mock Companion device provisioning failed with HTTP ${response.status}`)
  }
  return {
    baseUrl,
    deviceId,
    devicePrivateKeyJwk,
    deviceKeyThumbprint: createHash("sha256").update(publicKeyPem).digest("hex"),
    tenantId: MOCK_COMPANION_TENANT_ID,
    serverVersion: "1.0.0-e2e",
  }
}

export function companionConfigSecureStorage(
  primary: CompanionConfig,
  ...additional: CompanionConfig[]
): Record<string, string> {
  const hosts: Record<string, CompanionHostRecord> = {}
  const active: Record<string, string> = {}
  const credentials: Record<string, string> = {}
  const now = Date.now()
  for (const config of [primary, ...additional]) {
    if (!config.devicePrivateKeyJwk || !config.deviceKeyThumbprint) {
      throw new Error("a canonical device identity is required")
    }
    const accountNamespace = config.accountId ?? E2E_LOCAL_ACCOUNT_ID
    const hostId = config.targetId ?? config.deviceId
    const recordKey = `${encodeURIComponent(accountNamespace)}:${encodeURIComponent(hostId)}`
    active[accountNamespace] ??= recordKey
    hosts[recordKey] = {
      hostId,
      accountNamespace,
      tenantId: config.tenantId,
      label: config.hostName ?? hostId,
      endpoints: { baseUrl: config.baseUrl },
      tlsPin: config.serverFingerprint ?? null,
      cursorNamespace: recordKey,
      deviceId: config.deviceId,
      deviceKeyThumbprint: config.deviceKeyThumbprint,
      serverVersion: config.serverVersion,
      connection: {
        status: "unknown",
        generation: 0,
        lastOkAt: null,
        lastErrorAt: null,
        lastError: null,
      },
      createdAt: now,
      updatedAt: now,
    }
    credentials[`companion-host:${recordKey}:device-private-jwk`] = JSON.stringify(
      config.devicePrivateKeyJwk
    )
  }
  return {
    "cognia.companion.hosts.v2": JSON.stringify({ version: 2, hosts, active }),
    ...credentials,
  }
}

function spkiToPem(spki: ArrayBuffer): string {
  const base64 = Buffer.from(spki).toString("base64")
  const lines = base64.match(/.{1,64}/g)?.join("\n") ?? base64
  return `-----BEGIN PUBLIC KEY-----\n${lines}\n-----END PUBLIC KEY-----\n`
}
