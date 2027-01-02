import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { promisify } from "node:util"

import {
  isHostStateAppliedAction,
  isHostStateSnapshot,
  isHostStateSubmitResponse,
  sessionIndexChannel,
  sessionStateChannel,
  type HostStateAction,
} from "@cognia/agent-config-types/host-state"
import { expect, test, type Page, type Route, type Request, type WebSocket } from "@playwright/test"
import { webHeadlessInvitation } from "../../scripts/ci/compose-pair.mjs"
import type { HostFeatureManifestV2 } from "../../lib/platform/host-feature-manifest"
import { collectPages, isPage } from "../../lib/tauri/companion-paging"
import { createPairedAccount, openPairedComposer, unlockBrowserAccount } from "./helpers/pairing"

const composeDir = process.env.COGNIA_REAL_COMPOSE_DIR
const webOrigin = process.env.COGNIA_REAL_WEB_URL ?? "https://cognia.localhost"
const directOrigin = process.env.COGNIA_REAL_DIRECT_URL ?? "https://127.0.0.1:27890"
const secondDirectOrigin = process.env.COGNIA_REAL_SECOND_URL ?? "https://127.0.0.1:27891"
const oidcMemberOrigin =
  process.env.COGNIA_REAL_OIDC_MEMBER_URL ?? "https://member.cognia.localhost:27892"
const oidcOwnerOrigin =
  process.env.COGNIA_REAL_OIDC_OWNER_URL ?? "https://owner.cognia.localhost:27893"
const memberCapabilities = ["host.observe", "agent.run", "workspace.read"]

function required(value: string | undefined, name: string): string {
  if (!value) throw new Error(`${name} must be set for the web-headless suite`)
  return value
}

async function createHostSession(page: Page, manifest: HostFeatureManifestV2) {
  const scope = manifest.hostStateScope
  if (!scope) throw new Error("The paired Host did not declare its session scope")
  const channel = sessionIndexChannel(scope.runtimeTargetId)
  const snapshot = await page.evaluate(
    (params) => window.__cogniaE2ECompanion!.call("host_state_snapshot", params),
    { ...scope, channel }
  )
  if (!isHostStateSnapshot(snapshot) || snapshot.channel !== channel) {
    throw new Error("Expected the paired Host's session index")
  }
  const sessionId = randomUUID()
  const action = {
    ...scope,
    channel: sessionStateChannel(scope.runtimeTargetId, sessionId),
    hostId: snapshot.hostId,
    hostGeneration: snapshot.hostGeneration,
    sessionId,
    clientId: randomUUID(),
    clientSeq: 1,
    actionId: randomUUID(),
    createdAt: Date.now(),
    action: { kind: "session.create" },
  } satisfies HostStateAction
  const receipt = await page.evaluate(
    async (params) => {
      const companion = window.__cogniaE2ECompanion!
      const lease = (await companion.call("host_admin_lease_issue", {
        operations: ["host_state_submit"],
        ttlSeconds: 120,
      })) as { token: string }
      return companion.call("host_state_submit", { ...params, adminLease: lease.token })
    },
    { ...scope, actions: [action] }
  )
  if (!isHostStateSubmitResponse(receipt)) throw new Error("Missing Host session receipt")
  expect(receipt.results).toMatchObject([{ actionId: action.actionId, outcome: "applied" }])
  return { sessionId, actionId: action.actionId }
}

async function killHeadlessBrain(): Promise<void> {
  const cwd = required(composeDir, "COGNIA_REAL_COMPOSE_DIR")
  const script = [
    "attempt=0",
    'while [ "$attempt" -lt 12 ]; do',
    "  for file in /proc/[0-9]*/cmdline; do",
    "    command=\"$(tr '\\000' ' ' < \"$file\")\"",
    '    case "$command" in',
    '      "node /app/brain/cli.mjs serve"*)',
    '        pid="$(echo "$file" | cut -d/ -f3)"',
    '        kill -9 "$pid"',
    "        exit $?",
    "        ;;",
    "    esac",
    "  done",
    "  attempt=$((attempt + 1))",
    "  sleep 0.1",
    "done",
    "exit 1",
  ].join("\n")
  await promisify(execFile)(
    "docker",
    ["compose", "exec", "-T", "cognia-server", "sh", "-c", script],
    {
      cwd,
      timeout: 15_000,
      killSignal: "SIGKILL",
    }
  )
}

async function verifyStreamRecovery(page: Page, manifest: HostFeatureManifestV2) {
  const companionEvent = "host-state://action"
  await page.evaluate((topic) => window.__cogniaE2ECompanion!.subscribe(topic), companionEvent)
  await page.waitForFunction(
    () => window.__cogniaE2ECompanion!.activeTier() === "rtc-direct",
    undefined,
    { timeout: 45_000 }
  )
  const manifestPath = "/api/_rpc/host_feature_manifest"
  const isManifest = (request: Request) =>
    request.method() === "POST" && new URL(request.url()).pathname === manifestPath
  const readManifest = () =>
    page.evaluate(() => window.__cogniaE2ECompanion!.call("host_feature_manifest", {}))
  let httpCalls = 0
  const countHttp = (request: Request) => {
    if (isManifest(request)) httpCalls++
  }
  page.on("request", countHttp)
  try {
    await expect(readManifest()).resolves.toMatchObject({ platform: "headless" })
    expect(httpCalls).toBe(0)
    expect(await page.evaluate(() => window.__cogniaE2ECompanion!.activeTier())).toBe("rtc-direct")
  } finally {
    page.off("request", countHttp)
  }
  await page.evaluate(() => window.__cogniaE2ECompanion!.disableRtc())
  await page.waitForFunction(() => window.__cogniaE2ECompanion!.activeTier() === "ws-tunnel")
  const [response] = await Promise.all([
    page.waitForResponse((r) => isManifest(r.request())),
    readManifest(),
  ])
  expect(response.status()).toBe(200)

  // Keep the new socket closed until the Host has accepted a real mutation.
  // Its action must reach the application via replay before the live boundary.
  const release = Promise.withResolvers<void>()
  let paused = false
  const ticket = "**/api/auth/socket-ticket"
  const holdEvents = async (route: Route) => {
    const req = route.request()
    if (req.method() === "POST" && req.postDataJSON()?.channel === "events") {
      paused = true
      await release.promise
    }
    await route.continue()
  }
  const channels = ["claude://message", companionEvent]
  const received = {
    sockets: 0,
    resumed: false,
    replayed: 0,
    ready: false,
    subscribed: false,
    refused: false,
  }
  let detach: (() => void) | undefined
  const observe = (socket: WebSocket) => {
    const url = new URL(socket.url())
    if (url.pathname !== "/ws/events") return
    if (++received.sockets > 1) return
    const since = Number(url.searchParams.get("since"))
    received.resumed = Number.isSafeInteger(since) && since > 0
    let replaySeq = 0
    let live = false
    const onFrame = ({ payload }: { payload: string | Buffer }) => {
      const frame = JSON.parse(payload.toString())
      if (frame.type === "resync_required" || frame.type === "subscribe_error")
        received.refused = true
      if (frame.type === "stream_ready") {
        received.ready =
          !live &&
          replaySeq > since &&
          Number.isSafeInteger(frame.cursor) &&
          frame.cursor >= replaySeq
        live = true
      }
      if (frame.type === "subscribed") {
        if (frame.rejected.some((entry: { channel: string }) => channels.includes(entry.channel)))
          received.refused = true
        received.subscribed = live && channels.every((topic) => frame.channels.includes(topic))
      }
      const batch = frame.type === "event_batch" ? frame.frames : [frame]
      for (const item of batch) {
        if (
          item.type === companionEvent &&
          isHostStateAppliedAction(item.payload) &&
          item.payload.origin?.actionId === actionId &&
          item.payload.outcome === "applied"
        ) {
          if (!live && Number.isSafeInteger(item.seq)) replaySeq = item.seq
          received.replayed++
        }
      }
    }
    socket.on("framereceived", onFrame)
    detach = () => socket.off("framereceived", onFrame)
  }
  let actionId: string
  const deliveryCount = async () => {
    const events = await page.evaluate(
      (topic) => window.__cogniaE2ECompanion!.events(topic),
      companionEvent
    )
    return events.filter(
      (event) =>
        isHostStateAppliedAction(event) &&
        event.origin?.actionId === actionId &&
        event.outcome === "applied"
    ).length
  }
  await page.route(ticket, holdEvents)
  page.on("websocket", observe)
  try {
    await page.evaluate(() => window.__cogniaE2ECompanion!.reconnectWs())
    await expect.poll(() => paused, { timeout: 8_000 }).toBe(true)
    const created = await createHostSession(page, manifest)
    actionId = created.actionId
    release.resolve()
    await expect
      .poll(() => received, { timeout: 15_000 })
      .toEqual({
        sockets: 1,
        resumed: true,
        replayed: 1,
        ready: true,
        subscribed: true,
        refused: false,
      })
    await expect.poll(deliveryCount).toBe(1)
    return deliveryCount
  } finally {
    detach?.()
    release.resolve()
    page.off("websocket", observe)
    await page.unroute(ticket, holdEvents)
  }
}

test("pairing, chat, replay recovery, and browser reload remain one session", async ({ page }) => {
  const payload = await webHeadlessInvitation("COGNIA_REAL_PAIR_PAYLOAD")
  const targetId = await createPairedAccount(page, "Web Headless Core", payload)
  const runtime = await page.evaluate(() => window.__cogniaE2ECompanion!.runtime())
  expect(runtime).toMatchObject({
    targetId,
    deviceId: expect.any(String),
    baseUrl: webOrigin,
  })

  const manifest = (await page.evaluate(() =>
    window.__cogniaE2ECompanion!.call("host_feature_manifest", {})
  )) as HostFeatureManifestV2
  expect(manifest).toMatchObject({
    platform: "headless",
    hostIdentity: { kind: "cloud" },
    transportCapabilities: { eventStreamReady: 1 },
    deviceGrants: expect.arrayContaining([
      "host.observe",
      "agent.run",
      "workspace.read",
      "scheduler.manage",
    ]),
  })

  const composer = await openPairedComposer(page, "ai-sdk")
  const first = "Reply through the deterministic provider."
  const second = "Continue this session after reconnecting."
  const reply = "[web-headless-e2e] deterministic assistant reply"
  await page.evaluate(() => window.__cogniaE2ECompanion!.subscribe("claude://message"))
  const readTurns = () =>
    page.evaluate(
      async ({ first, second, reply }) => {
        const messages = await window.__cogniaReadMessages!()
        const sessions = (role: string, text: string) =>
          messages.filter((m) => m.role === role && m.text === text).map((m) => m.sessionId)
        return {
          first: sessions("user", first),
          second: sessions("user", second),
          replies: sessions("assistant", reply),
        }
      },
      { first, second, reply }
    )

  async function send(prompt: string, turn: number) {
    const before = await page.evaluate(
      () => window.__cogniaE2ECompanion!.events("claude://message").length
    )
    await composer.fill(prompt)
    await composer.press("Enter")
    await expect.poll(async () => (await readTurns()).first).toEqual([expect.any(String)])
    const [sessionId] = (await readTurns()).first
    await page.waitForFunction(
      ({ sessionId, reply, before }) => {
        const frames = window.__cogniaE2ECompanion!.events("claude://message").slice(before) as {
          sessionId?: string
          type?: string
          event?: { type?: string; is_error?: boolean }
        }[]
        const current = frames.filter((frame) => frame.sessionId === sessionId)
        if (
          current.some(
            (frame) =>
              frame.type === "error" || (frame.event?.type === "result" && frame.event.is_error)
          )
        ) {
          throw new Error("Headless turn failed before delivering the fixture response")
        }
        return JSON.stringify(current).includes(reply)
      },
      { sessionId, reply, before },
      { timeout: 45_000 }
    )
    const visible = page.getByRole("log").getByText(reply, { exact: true })
    await expect(visible).toHaveCount(turn)
    await expect(visible.last()).toBeVisible()
    await expect(page.getByRole("button", { name: /^stop$/i })).toHaveCount(0)
    return sessionId
  }
  const sessionId = await send(first, 1)
  await expect.poll(readTurns).toEqual({ first: [sessionId], second: [], replies: [sessionId] })
  const replayDeliveries = await verifyStreamRecovery(page, manifest)
  await send(second, 2)
  const turns = { first: [sessionId], second: [sessionId], replies: [sessionId, sessionId] }
  await expect.poll(readTurns).toEqual(turns)
  expect(await replayDeliveries()).toBe(1)

  const privateMaterial = await page.evaluate(() => {
    return Object.values(window.localStorage).some(
      (value: string) =>
        value.includes("PRIVATE KEY") ||
        /"(?:device|signaling)PrivateKeyJwk"\s*:/.test(value) ||
        (/"kty"\s*:/.test(value) && /"d"\s*:/.test(value))
    )
  })
  expect(privateMaterial).toBe(false)

  await page.reload({ waitUntil: "domcontentloaded" })
  await unlockBrowserAccount(page, "Web Headless Core")
  await page.waitForFunction(() => Boolean(window.__cogniaE2ECompanion))
  await expect
    .poll(() => page.evaluate(() => window.__cogniaE2ECompanion!.runtime()))
    .toMatchObject({ targetId: runtime!.targetId, deviceId: runtime!.deviceId })
  await expect(
    page.evaluate(() => window.__cogniaE2ECompanion!.call("host_feature_manifest", {}))
  ).resolves.toMatchObject({ platform: "headless" })
  await expect.poll(readTurns).toEqual(turns)
})

test("Brain restart fails bridge-only work fast and recovers without duplicate mutation", async ({
  page,
}) => {
  await createPairedAccount(
    page,
    "Web Headless Lifecycle",
    await webHeadlessInvitation("COGNIA_REAL_LIFECYCLE_PAIR_PAYLOAD")
  )
  const runtimeBefore = await page.evaluate(() => window.__cogniaE2ECompanion!.runtime())
  const manifest = (await page.evaluate(() =>
    window.__cogniaE2ECompanion!.call("host_feature_manifest", {})
  )) as HostFeatureManifestV2
  const { sessionId } = await createHostSession(page, manifest)
  const uniqueContent = "single mutation " + Date.now()

  await killHeadlessBrain()
  const startedAt = Date.now()
  await expect(
    page.evaluate(() =>
      window.__cogniaE2ECompanion!.call("app_settings_update", {
        patch: { colorTheme: "ocean" },
      })
    )
  ).rejects.toThrow(/available|bridge|connect/i)
  expect(Date.now() - startedAt).toBeLessThan(10_000)

  await expect
    .poll(
      async () => {
        try {
          const current = (await page.evaluate(() =>
            window.__cogniaE2ECompanion!.call("host_feature_manifest", {})
          )) as { platform?: string }
          return current.platform
        } catch {
          return "unavailable"
        }
      },
      { timeout: 60_000 }
    )
    .toBe("headless")
  await page.waitForFunction(() => window.__cogniaE2ECompanion!.connectionState() === "connected")

  await expect(
    page.evaluate(
      ({ sessionId: id, content }) =>
        window.__cogniaE2ECompanion!.call("message_send", {
          session_id: id,
          content,
          role: "user",
        }),
      { sessionId, content: uniqueContent }
    )
  ).resolves.toEqual(expect.anything())

  const messages = await collectPages(
    async (pageToken) => {
      const result = await page.evaluate(
        (params) => window.__cogniaE2ECompanion!.call("message_get_by_session", params),
        { session_id: sessionId, pageSize: 100, pageToken }
      )
      if (!isPage(result)) throw new Error("Expected a page of Host messages")
      return result
    },
    { requireComplete: true }
  )
  expect(messages).toMatchObject([
    {
      id: expect.any(String),
      sessionId,
      role: "user",
      parts: [{ type: "text", text: uniqueContent }],
    },
  ])
  await expect(page.evaluate(() => window.__cogniaE2ECompanion!.runtime())).resolves.toMatchObject({
    targetId: runtimeBefore!.targetId,
    deviceId: runtimeBefore!.deviceId,
  })
})

async function deviceStatuses(page: Page): Promise<Record<string, string>> {
  const result = await page.evaluate(() =>
    window.__cogniaE2ECompanion!.request("GET", "/api/devices")
  )
  expect(result.status).toBe(200)
  const { devices } = result.body as { devices: Array<{ deviceId: string; status: string }> }
  return Object.fromEntries(devices.map(({ deviceId, status }) => [deviceId, status]))
}

test("authorization revocation and target switching stay isolated", async ({ browser, page }) => {
  await createPairedAccount(
    page,
    "Web Headless Admin",
    await webHeadlessInvitation("COGNIA_REAL_ADMIN_PAIR_PAYLOAD")
  )
  const firstRuntime = await page.evaluate(() => window.__cogniaE2ECompanion!.runtime())

  const adminId = firstRuntime!.deviceId!
  const revokeeContext = await browser.newContext({
    baseURL: webOrigin,
    ignoreHTTPSErrors: true,
    serviceWorkers: "block",
  })
  try {
    const revokeePage = await revokeeContext.newPage()
    await createPairedAccount(
      revokeePage,
      "Web Headless Revokee",
      await webHeadlessInvitation("COGNIA_REAL_REVOKEE_PAIR_PAYLOAD")
    )
    const revokeeRuntime = await revokeePage.evaluate(() => window.__cogniaE2ECompanion!.runtime())
    expect(revokeeRuntime?.deviceId).not.toBe(firstRuntime?.deviceId)
    const otherId = revokeeRuntime!.deviceId!
    expect(await deviceStatuses(page)).toMatchObject({ [adminId]: "active", [otherId]: "active" })

    const replaceCapabilities = (capabilities: string[]) =>
      page.evaluate(
        ({ deviceId, capabilities }) =>
          window.__cogniaE2ECompanion!.request(
            "PUT",
            "/api/devices/" + deviceId + "/capabilities",
            {
              capabilities,
            }
          ),
        { deviceId: revokeeRuntime!.deviceId, capabilities }
      )
    const readGrants = () =>
      revokeePage.evaluate(async () => {
        const manifest = (await window.__cogniaE2ECompanion!.call("host_feature_manifest", {})) as {
          deviceGrants: string[]
        }
        return manifest.deviceGrants
      })
    const initialGrants = await readGrants()
    expect(initialGrants).toEqual(expect.arrayContaining(["host.admin", "scheduler.manage"]))
    await expect(replaceCapabilities(memberCapabilities)).resolves.toMatchObject({
      status: 400,
      body: { code: "invalid_device_capabilities" },
    })
    expect(await readGrants()).toEqual(initialGrants)

    const reducedGrants = [...memberCapabilities, "host.admin"].sort()
    await expect(replaceCapabilities(reducedGrants)).resolves.toMatchObject({
      status: 200,
      body: { capabilities: reducedGrants },
    })
    await expect.poll(async () => (await readGrants()).sort()).toEqual(reducedGrants)

    const revoked = await page.evaluate(
      (deviceId) => window.__cogniaE2ECompanion!.request("DELETE", "/api/devices/" + deviceId),
      revokeeRuntime!.deviceId
    )
    expect(revoked).toMatchObject({
      status: 200,
      body: { revokedDeviceId: revokeeRuntime!.deviceId },
    })
    expect(await deviceStatuses(page)).toMatchObject({ [adminId]: "active", [otherId]: "revoked" })
    await revokeePage.waitForFunction(
      () =>
        window.__cogniaE2ECompanion!.activeTier() === null ||
        window.__cogniaE2ECompanion!.connectionState() !== "connected"
    )
    await expect(
      revokeePage.evaluate(() => window.__cogniaE2ECompanion!.call("host_feature_manifest", {}))
    ).rejects.toThrow()
  } finally {
    await revokeeContext.close()
  }

  const secondRuntime = await page.evaluate(
    (payload) => window.__cogniaE2ECompanion!.pair(payload),
    await webHeadlessInvitation("COGNIA_REAL_SECOND_PAIR_PAYLOAD")
  )
  expect(secondRuntime.targetId).not.toBe(firstRuntime!.targetId)
  expect(secondRuntime.databaseName).not.toBe(firstRuntime!.databaseName)
  expect(secondRuntime.baseUrl).toBe(secondDirectOrigin)
  const verifySelection = async (selected: string, excluded: string) => {
    const devices = await deviceStatuses(page)
    expect(devices[selected]).toBe("active")
    expect(devices[excluded]).toBeUndefined()
  }
  await verifySelection(secondRuntime.deviceId, adminId)

  const targets = await page.evaluate(() => window.__cogniaE2ECompanion!.targets())
  expect(targets).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: "web-standalone", kind: "standalone" }),
      expect.objectContaining({ id: firstRuntime!.targetId, kind: "companion" }),
      expect.objectContaining({ id: secondRuntime.targetId, kind: "companion" }),
    ])
  )

  await page.evaluate(
    (targetId) => window.__cogniaE2ECompanion!.switchTarget(targetId),
    firstRuntime!.targetId
  )
  await expect(page.evaluate(() => window.__cogniaE2ECompanion!.runtime())).resolves.toMatchObject({
    targetId: firstRuntime!.targetId,
    databaseName: firstRuntime!.databaseName,
    deviceId: firstRuntime!.deviceId,
  })
  await verifySelection(adminId, secondRuntime.deviceId)
  await page.evaluate(
    (targetId) => window.__cogniaE2ECompanion!.switchTarget(targetId),
    secondRuntime.targetId
  )
  await expect(page.evaluate(() => window.__cogniaE2ECompanion!.runtime())).resolves.toMatchObject({
    targetId: secondRuntime.targetId,
    databaseName: secondRuntime.databaseName,
    deviceId: secondRuntime.deviceId,
  })
  await verifySelection(secondRuntime.deviceId, adminId)
})

test("CORS and private-network access are explicit", async ({ request }) => {
  const allowedPreflight = await request.fetch(directOrigin + "/api/auth/config", {
    method: "OPTIONS",
    headers: {
      Origin: webOrigin,
      "Access-Control-Request-Method": "GET",
      "Access-Control-Request-Headers": "content-type,dpop",
      "Access-Control-Request-Private-Network": "true",
    },
  })
  expect(allowedPreflight.headers()["access-control-allow-origin"]).toBe(webOrigin)
  expect(allowedPreflight.headers()["access-control-allow-private-network"]).toBe("true")
  expect(allowedPreflight.headers().vary).toContain("Origin")

  const deniedPreflight = await request.fetch(directOrigin + "/api/auth/config", {
    method: "OPTIONS",
    headers: {
      Origin: "https://evil.example",
      "Access-Control-Request-Method": "GET",
      "Access-Control-Request-Private-Network": "true",
    },
  })
  expect(deniedPreflight.headers()["access-control-allow-origin"]).toBeUndefined()
  expect(deniedPreflight.headers()["access-control-allow-private-network"]).toBeUndefined()
})

test("OIDC member and Owner sessions remain tenant- and scope-bound", async ({
  browser,
  page: memberPage,
}) => {
  await createPairedAccount(
    memberPage,
    "Web Headless OIDC Member",
    await webHeadlessInvitation("COGNIA_REAL_OIDC_MEMBER_PAIR_PAYLOAD")
  )
  await expect(
    memberPage.evaluate(() => window.__cogniaE2ECompanion!.runtime())
  ).resolves.toMatchObject({
    baseUrl: oidcMemberOrigin,
  })
  const memberManifest = (await memberPage.evaluate(() =>
    window.__cogniaE2ECompanion!.call("host_feature_manifest", {})
  )) as { deviceGrants: string[] }
  expect(memberManifest.deviceGrants.toSorted()).toEqual(
    [...memberCapabilities, "client.read", "client.write"].sort()
  )
  await expect(
    memberPage.evaluate(() => window.__cogniaE2ECompanion!.request("GET", "/api/devices"))
  ).resolves.toMatchObject({ status: 403 })
  const readOrgUsage = (page: Page) =>
    page.evaluate(() =>
      window.__cogniaE2ECompanion!.request("POST", "/api/_rpc/org_member_usage_get", {})
    )
  await expect(readOrgUsage(memberPage)).resolves.toMatchObject({ status: 403 })
  const oidcOwnerPairPayload = await webHeadlessInvitation("COGNIA_REAL_OIDC_OWNER_PAIR_PAYLOAD")
  await expect(
    memberPage.evaluate(
      (payload) => window.__cogniaE2ECompanion!.pair(payload),
      oidcOwnerPairPayload
    )
  ).rejects.toThrow(/issuer, resource, or client does not match/)
  await expect(
    memberPage.evaluate(() => window.__cogniaE2ECompanion!.runtime())
  ).resolves.toMatchObject({
    baseUrl: oidcMemberOrigin,
  })
  const ownerContext = await browser.newContext({
    baseURL: webOrigin,
    ignoreHTTPSErrors: true,
    serviceWorkers: "block",
  })
  try {
    const ownerPage = await ownerContext.newPage()
    await createPairedAccount(ownerPage, "Web Headless OIDC Owner", oidcOwnerPairPayload)
    await expect(
      ownerPage.evaluate(() => window.__cogniaE2ECompanion!.runtime())
    ).resolves.toMatchObject({
      baseUrl: oidcOwnerOrigin,
    })
    const ownerManifest = await ownerPage.evaluate(() =>
      window.__cogniaE2ECompanion!.call("host_feature_manifest", {})
    )
    expect(ownerManifest).toMatchObject({
      deviceGrants: expect.arrayContaining(["host.admin", "device.admin", "scheduler.manage"]),
    })
    await expect(readOrgUsage(ownerPage)).resolves.toMatchObject({
      status: 200,
      body: { result: { members: [expect.objectContaining({ userId: "usr_e2e-owner" })] } },
    })
    await expect(
      ownerPage.evaluate(() => window.__cogniaE2ECompanion!.request("GET", "/api/devices"))
    ).resolves.toMatchObject({ status: 403, body: { code: "host_surface_forbidden" } })
    await expect(readOrgUsage(memberPage)).resolves.toMatchObject({ status: 403 })
  } finally {
    await ownerContext.close()
  }
})
