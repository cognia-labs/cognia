/**
 * Mobile E2E: a paired phone whose Host does not answer, on a conversation
 * with history.
 *
 * Three surfaces used to report that one state at once: the shell's offline
 * banner ("Reconnecting…"), the route's read-only Alert, and the chat's
 * "Waiting for your host" card above the transcript. With history the chat
 * now reports it as one line docked on the composer, and the two generic
 * bands stand down while it does (`lib/runtime/connection-notice-claim.ts`).
 *
 * The same screen pins the phone's message action bars: with the long-press
 * sheet as every row's action host, only the latest settled reply keeps an
 * inline bar.
 *
 * The device is genuinely paired with the mock Companion, then the Host is
 * taken off the network (every HTTP request refused, every socket closed) —
 * a desktop that went to sleep — so the runtime gate, the snapshot and the
 * banners all run for real against an unreachable Host.
 */

import { subSessionId } from "@/lib/ai/agent/team/session-id"
import { expect, test, type Page } from "@/tests/e2e/fixtures/test"

import { bootstrapCogniaMobile, waitForTestGlobals } from "../helpers/db-reset"
import { injectCapacitor } from "../helpers/inject-capacitor"
import { seedCharacter, seedSkill, seedTeam } from "../helpers/seed-workflow"
import {
  bootstrapMirroredPhone,
  companionConfigSecureStorage,
  hostCalls,
  mockV2BaseUrl,
  provisionMockCompanionConfig,
  serveCompanionEvents,
} from "./companion-fixture"

test.use({ serviceWorkers: "block" })

async function openReleaseGroup(
  page: Page,
  host: Awaited<ReturnType<typeof serveCompanionEvents>>
) {
  const characterId = await seedCharacter(page, { name: "Release reviewer" })
  const teamId = await seedTeam(page, { name: "Release group", members: [{ characterId }] })
  const { sessionId } = await page.evaluate(
    (id) => window.__cogniaSeedConversation!({ teamId: id, turns: 1, title: "Release history" }),
    teamId
  )
  await page.goto(`/?session=${encodeURIComponent(sessionId)}`, { waitUntil: "domcontentloaded" })
  const log = page.getByRole("log")
  await expect(log.getByText("Question number 0", { exact: true })).toBeVisible()
  await expect(page.getByTestId("welcome-composer")).toBeHidden()
  const composer = page.getByRole("textbox", { name: "Message", exact: true })
  await expect(composer).toBeEditable()
  await expect.poll(host.subscribed).toBe(true)
  const roomCalls = async (command: "room_send" | "room_stop") =>
    (await hostCalls()).filter(
      (call) =>
        call.command === command && (call.body as { sessionId: string }).sessionId === sessionId
    )
  const sends = () => roomCalls("room_send")
  const stop = page.getByTestId("composer-stop")
  function replyWith(reply: string) {
    const member = subSessionId(sessionId, characterId, "release-review")
    for (const event of [
      { type: "assistant", message: { id: "review", content: [{ type: "text", text: reply }] } },
      { type: "result", subtype: "success", duration_ms: 5 },
    ]) {
      host.sendEvent({ type: "event", sessionId: member, event })
    }
    host.sendEvent({ type: "session_ended", sessionId: member, error: null })
  }
  return { log, composer, roomCalls, sends, stop, replyWith }
}

test.describe("mobile — chat with a paired Host", () => {
  test("@critical retries a refused group turn with its skill and shows the member reply", async ({
    page,
  }) => {
    const host = await serveCompanionEvents(page, mockV2BaseUrl(), { roomAck: "hold" })
    const settlementId = "room-e2e-before-first-member"
    await bootstrapMirroredPhone(page, {
      roomSendResults: [
        { accepted: false },
        { accepted: true },
        { accepted: true, replyExpected: false },
        { accepted: true, settlementId },
      ],
    })
    const skill = "Release checklist"
    const skillId = await seedSkill(page, { name: skill, body: "Check release evidence" })
    const { log, composer, roomCalls, sends, stop, replyWith } = await openReleaseGroup(page, host)
    await page.getByTestId("composer-plus-toggle").click()
    const sheet = page.getByTestId("composer-plus-menu")
    await sheet.getByTestId("composer-skill-trigger").click()
    const item = sheet.getByRole("option", { name: skill, exact: true })
    await item.click()
    await expect(item).toHaveAttribute("data-picked", "true")
    await sheet.getByTestId("composer-plus-back").click()
    await page.keyboard.press("Escape")
    await expect(sheet).toBeHidden()

    const prompt = "Review the launch notes"
    const sent = log.getByText(prompt, { exact: true })
    await expect.poll(host.canSettle).toBe(true)
    await composer.fill(prompt)
    await composer.press("Enter")
    await stop.click()
    await expect.poll(() => roomCalls("room_stop")).toHaveLength(1)
    host.releaseRoomAck()
    await expect(composer).toHaveValue(prompt)
    await expect(sent).toHaveCount(0)
    await expect(stop).toHaveCount(0)
    expect(await sends()).toHaveLength(0)
    await composer.press("Enter")
    await expect.poll(sends).toHaveLength(1)
    await expect(composer).toHaveValue(prompt)
    await expect(sent).toHaveCount(0)
    await expect(stop).toHaveCount(0)
    await composer.press("Enter")
    await expect.poll(sends).toHaveLength(2)
    const attempts = await sends()
    for (const attempt of attempts) {
      expect(attempt.body).toMatchObject({ content: prompt, ephemeralSkillIds: [skillId] })
      expect(attempt.idempotencyKey).toBeTruthy()
    }
    expect(attempts[1].idempotencyKey).not.toEqual(attempts[0].idempotencyKey)
    await expect(composer).toHaveValue("")
    await expect(sent).toHaveCount(1)
    await expect(stop).toBeVisible()

    const reply = "Release evidence confirmed"
    replyWith(reply)
    await expect(log.getByText(reply, { exact: true })).toBeVisible()
    await expect(stop).toHaveCount(0)
    await expect(sent).toHaveCount(1)
    expect(await sends()).toHaveLength(2)

    const note = "Record this note without a reply"
    await composer.fill(note)
    await composer.press("Enter")
    await expect.poll(sends).toHaveLength(3)
    const quiet = (await sends())[2]
    expect(quiet.body).toMatchObject({ content: note })
    expect(quiet.body).not.toHaveProperty("ephemeralSkillIds")
    await expect(log.getByText(note, { exact: true })).toBeVisible()
    await expect(stop).toHaveCount(0)
    await expect(composer).toHaveValue("")
    await expect(composer).toBeEditable()

    await expect.poll(host.canSettle).toBe(true)
    const saved = "Save this even if preparation fails"
    await composer.fill(saved)
    await composer.press("Enter")
    await expect.poll(sends).toHaveLength(4)
    await expect(stop).toBeVisible()
    host.settle(settlementId, true)
    await expect(stop).toHaveCount(0)
    await expect(page.getByRole("alert").filter({ hasText: "Interrupted" })).toBeVisible()
    await expect(log.getByText(saved, { exact: true })).toBeVisible()
    await expect(composer).toHaveValue("")
    await expect(composer).toBeEditable()
    expect(await sends()).toHaveLength(4)
  })

  test("keeps an accepted turn and handles legacy replies when settlement events are refused", async ({
    page,
  }) => {
    const host = await serveCompanionEvents(page, mockV2BaseUrl(), { roomAck: "reject" })
    await bootstrapMirroredPhone(page, {
      roomSendResults: [{ accepted: true, settlementId: "unavailable" }, { accepted: true }],
    })
    const { log, composer, sends, stop, replyWith } = await openReleaseGroup(page, host)
    await expect.poll(host.rejectedRoom).toBe(true)
    const accepted = "Keep the accepted review"
    await composer.fill(accepted)
    await composer.press("Enter")
    await expect.poll(sends).toHaveLength(1)
    await expect(composer).toHaveValue("")
    await expect(stop).toHaveCount(0)
    await expect(log.getByText(accepted, { exact: true })).toHaveCount(1)

    const followUp = "Review the remaining items"
    await composer.fill(followUp)
    await composer.press("Enter")
    await expect.poll(sends).toHaveLength(2)
    await expect(stop).toBeVisible()
    const reply = "Remaining items reviewed"
    replyWith(reply)
    await expect(log.getByText(reply, { exact: true })).toBeVisible()
    await expect(stop).toHaveCount(0)
    await expect(composer).toBeEditable()
    await expect(log.getByText(accepted, { exact: true })).toHaveCount(1)
    expect((await sends()).map((call) => call.body)).toMatchObject([
      { content: accepted },
      { content: followUp },
    ])
  })

  test("reports the Host once, on the composer, and keeps one action bar", async ({
    page,
  }, testInfo) => {
    // Four full app boots (onboarding bootstrap, paired boot, cold reload over
    // the seed, then the chat) — past the mobile project's 90s on a dev server.
    test.setTimeout(180_000)
    const baseUrl = mockV2BaseUrl()
    const companionConfig = await provisionMockCompanionConfig(baseUrl)
    await injectCapacitor(page, {
      network: { connected: true, connectionType: "wifi" },
      secureStorage: companionConfigSecureStorage(companionConfig),
    })
    await page.goto("/onboarding")
    await bootstrapCogniaMobile(page, "paired", {
      onboardingProgress: { version: 2, path: "completed", completedAt: "2026-09-07T00:00:00.000Z" },
    })
    await waitForTestGlobals(page)

    // The Host goes away: the phone's network is fine, nothing answers it.
    const host = new URL(baseUrl)
    await page.route(`${baseUrl}/**`, (route) => route.abort("connectionrefused"))
    await page.routeWebSocket(
      (url) => url.host === host.host,
      (ws) => ws.close({ code: 1006, reason: "host unreachable" })
    )

    // A fresh load, as the other paired specs do after the bootstrap.
    await page.goto("/", { waitUntil: "domcontentloaded" })
    await expect(page.getByTestId("mobile-nav-trigger")).toBeVisible({ timeout: 30_000 })
    await waitForTestGlobals(page)

    // Seeded only now: a paired boot switches to the Host-scoped database, so a
    // conversation written before it would sit in a database the shell no
    // longer reads.
    const { sessionId } = await page.evaluate(async () => {
      if (!window.__cogniaSeedConversation) throw new Error("seed bridge unavailable")
      return window.__cogniaSeedConversation({ turns: 3, title: "Runtime strip" })
    })
    // Boot again over the seeded rows. Seeding writes under a live shell, and a
    // write that lands while the session's history read is in flight gets that
    // read discarded as superseded (`use-sessions.ts`); a cold boot reads the
    // rows the way a returning user's app does.
    await page.goto("/", { waitUntil: "domcontentloaded" })
    await expect(page.getByTestId("mobile-nav-trigger")).toBeVisible({ timeout: 30_000 })

    // Opened the way a phone user opens one: from the conversation drawer.
    await page.getByTestId("mobile-nav-trigger").click()
    await page.getByTestId(`mobile-channel-row-${sessionId}`).click()

    await expect(page.getByText("Answer number 1.", { exact: false })).toBeVisible({
      timeout: 30_000,
    })

    // One line on the composer's top edge, with the way out on it.
    const strip = page.getByTestId("chat-runtime-strip")
    await expect(strip).toBeVisible({ timeout: 30_000 })
    await expect(strip).toHaveAttribute("role", "status")
    await expect(page.getByTestId("chat-runtime-strip-action")).toHaveText("Settings")
    expect((await strip.boundingBox())!.height).toBeLessThanOrEqual(36)

    // ...and nothing else saying the same thing.
    await expect(page.getByTestId("chat-runtime-notice")).toHaveCount(0)
    // The shell banner stands down entirely: the strip reports the Host AND
    // the outbound queue (writes the Host refused while it was away).
    await expect(page.getByTestId("offline-banner")).toHaveCount(0)
    // Neither the banner's band nor the route boundary's read-only band.
    await expect(page.getByTestId("runtime-status-band")).toHaveCount(0)

    // The composer says why it is off, not "pick a conversation".
    await expect(page.getByPlaceholder("You can send once the host reconnects")).toBeDisabled()

    // Three turns, one inline action bar: the latest reply's.
    await expect(page.getByRole("button", { name: "Copy message" })).toHaveCount(1)

    const shot = testInfo.outputPath("runtime-strip.png")
    await page.screenshot({ path: shot })
    await testInfo.attach("runtime-strip", { path: shot, contentType: "image/png" })
  })
})
