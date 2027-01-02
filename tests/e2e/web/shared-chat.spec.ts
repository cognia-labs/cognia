import { expect, test, type Page } from "@/tests/e2e/fixtures/test"
import {
  installCollabScenario,
  seedGuestRequests,
  GUEST_ID,
  ORG_ID,
  USER_ID,
  type CollabScenario,
} from "../helpers/shared-chat"
import { bootstrapStandaloneWebChat, readDexieRows, waitForTestGlobals } from "../helpers/db-reset"
import { reloadIntoConversation } from "../helpers/reopen-conversation"

// Keep the mock collaboration transport owned by Playwright: the production
// service worker otherwise forwards requests outside page.route interception.
test.use({ serviceWorkers: "block" })

async function configureStandaloneChat(page: Page) {
  await bootstrapStandaloneWebChat(page)
  await openPrivateConversation(page)
}

/**
 * The sharing controls live on the summary card's sharing row (and in the
 * task overview panel). The card floats on a wide window and is a popover
 * under its title-bar button otherwise.
 */
async function openTaskSummary(page: Page) {
  const row = page.getByTestId("summary-row-sharing")
  const collapsed = page.getByRole("button", { name: /^Task summary/, expanded: false }).first()
  await expect(row.or(collapsed).first()).toBeVisible()
  if (!(await row.isVisible())) await collapsed.click()
  await expect(row).toBeVisible()
}

async function reopenImportedHistory(page: Page) {
  const prompt = "Private history before sharing"
  await reloadIntoConversation(page, prompt)
  await waitForTestGlobals(page, 30_000, true)
  const log = page.getByRole("log")
  await expect(log.getByText(prompt, { exact: true })).toBeVisible()
  await expect(log.getByText(`[mock-anthropic-echo] ${prompt}`, { exact: true })).toBeVisible()
  await openTaskSummary(page)
}

async function openPrivateConversation(page: Page, prompt = "Private history before sharing") {
  await page.getByRole("button", { name: "New conversation", exact: true }).first().click()
  const composer = page.getByTestId("welcome-composer").getByRole("textbox", { name: /message/i })
  await expect(composer).toBeVisible()
  await composer.fill(prompt)
  await composer.press("Enter")
  await expect(
    page.getByRole("log").getByText(`[mock-anthropic-echo] ${prompt}`, { exact: true })
  ).toBeVisible({ timeout: 30_000 })
  // Wait for the durable assistant snapshot before importing the conversation.
  await expect(page.getByRole("button", { name: "Send", exact: true }).first()).toBeVisible()
  await openTaskSummary(page)
}

async function openSharingOptions(page: Page) {
  await page.getByRole("button", { name: "Open private conversation controls" }).click()
  const dialog = page.getByRole("dialog", { name: "Private conversation", exact: true })
  await expect(dialog.getByRole("radio", { name: "Share from now on" })).toBeChecked()
  await expect(dialog.getByRole("button", { name: /convert and share/i })).toHaveCount(0)
  return dialog
}

async function selectFullHistory(page: Page) {
  const dialog = await openSharingOptions(page)
  const fullHistory = dialog.getByRole("radio", { name: "Share the full history" })
  await fullHistory.click()
  await expect(fullHistory).toBeChecked()
}

async function createGuestInvitation(page: Page, scenario: CollabScenario) {
  await page.getByRole("checkbox", { name: "External guest" }).check()
  await page.getByRole("button", { name: "Create invite", exact: true }).click()
  const copy = page.getByRole("button", { name: "Copy one-time invite token" })
  await expect(copy).toBeVisible()
  expect(scenario.invites).toMatchObject([
    {
      sessionId: "shared-e2e",
      status: "pending",
      createdByUserId: USER_ID,
      role: "member",
      guest: true,
    },
  ])
  return copy
}

/** Asks for the review, which is what shows the history that would go. */
async function reviewFullHistory(page: Page) {
  await selectFullHistory(page)
  await page.getByRole("button", { name: /convert and share/i }).click()
  const review = page.getByRole("alertdialog", { name: "Share the full history?" })
  await expect(review).toBeVisible()
  return review
}

async function shareFullHistory(page: Page) {
  const review = await reviewFullHistory(page)
  await review.getByRole("button", { name: "Share history", exact: true }).click()
  await expect(
    page.getByRole("button", { name: "Open shared conversation controls" })
  ).toBeVisible()
}

test.describe("web — shared AI chat", () => {
  let scenario: CollabScenario
  test.beforeEach(async ({ page }) => {
    scenario = await installCollabScenario(page)
    await configureStandaloneChat(page)
  })

  test.afterEach(async () => {
    if (test.info().status !== test.info().expectedStatus) {
      await test.info().attach("collaboration-requests", {
        body: JSON.stringify(scenario.requests),
        contentType: "application/json",
      })
    }
  })

  test("@critical Share from now on keeps earlier messages private after reopening", async ({
    page,
  }) => {
    const dialog = await openSharingOptions(page)
    await dialog.getByRole("button", { name: "Start shared conversation", exact: true }).click()
    await expect(dialog).toBeHidden()
    await openTaskSummary(page)
    await expect(
      page.getByRole("button", { name: "Open shared conversation controls" })
    ).toBeVisible()
    expect(scenario.session).toMatchObject({ status: "active" })
    expect(
      scenario.requests.filter(
        (item) => item.method === "POST" && item.pathname.endsWith("/chat-sessions")
      )
    ).toMatchObject([{ body: { importing: false } }])
    expect(scenario.events).toHaveLength(0)
    const earlier = "Private history before sharing"
    const later = "Only this message belongs to the new room"
    const log = page.getByRole("log")
    await expect(log.getByText(earlier, { exact: true })).toHaveCount(0)
    const composer = page.getByRole("textbox", { name: /message/i }).first()
    await composer.fill(later)
    await composer.press("Enter")
    await expect(log.getByText(later, { exact: true })).toBeVisible()
    await expect
      .poll(() => scenario.events.filter((event) => event.kind === "message.created"))
      .toMatchObject([
        {
          sessionId: "shared-e2e",
          actor: { id: USER_ID },
          payload: { role: "user", parts: [{ type: "text", text: later }] },
        },
      ])
    const shared = await reloadIntoConversation(page, later)
    await expect(log.getByText(later, { exact: true })).toBeVisible()
    await expect(log.getByText(earlier, { exact: true })).toHaveCount(0)
    const original = await reloadIntoConversation(page, earlier)
    expect(original).not.toBe(shared)
    await expect(log.getByText(earlier, { exact: true })).toBeVisible()
    await expect(log.getByText(later, { exact: true })).toHaveCount(0)
    await openTaskSummary(page)
    await expect(
      page.getByRole("button", { name: "Open private conversation controls" })
    ).toBeVisible()
    expect(scenario.requests.filter((item) => item.pathname.endsWith("/import"))).toHaveLength(0)
    expect(scenario.events.filter((event) => event.kind === "message.created")).toHaveLength(1)
  })

  test("@critical imports full history only after explicit confirmation", async ({ page }) => {
    const review = await reviewFullHistory(page)
    await expect(review.getByText(/2 messages and 0 attachments/i)).toBeVisible()
    expect(scenario.session).toBeNull()
    expect(scenario.events).toHaveLength(0)
    await review.getByRole("button", { name: "Share history", exact: true }).click()
    await expect
      .poll(() => scenario.events.filter((event) => event.kind === "message.created").length)
      .toBe(2)
    await expect(page.getByText(/conversation is now shared/i)).toBeVisible()

    // A reload lands on the welcome (ADR-0270 §1); reopen the shared
    // conversation through its link.
    await reopenImportedHistory(page)
    await expect(
      page.getByRole("button", { name: "Open shared conversation controls" })
    ).toBeVisible()
  })

  test("@critical manages Guest, queue, and high-risk approval from the shared drawer", async ({
    page,
  }) => {
    await shareFullHistory(page)
    seedGuestRequests(scenario)
    await reopenImportedHistory(page)

    await page.getByRole("button", { name: "Open shared conversation controls" }).click()
    await expect(page.getByText("External Reviewer")).toBeVisible()
    await expect(
      page.getByRole("region", { name: "Members (2)" }).getByText("External guest")
    ).toBeVisible()
    await expect(page.getByText(/#1 queued by/)).toBeVisible()
    await expect(page.getByText("delete production artifact")).toBeVisible()

    await page.getByRole("button", { name: "Approve", exact: true }).click()
    await expect(page.getByText("delete production artifact")).toHaveCount(0)
    await expect(page.getByText("No pending approvals.", { exact: true })).toBeVisible()
    expect(
      scenario.requests.filter(
        (request) => request.method === "PATCH" && request.pathname.includes("/approvals/")
      )
    ).toEqual([
      {
        method: "PATCH",
        pathname: `/v1/orgs/${ORG_ID}/chat-sessions/shared-e2e/approvals/approval-e2e`,
        body: { status: "approved", baseRevision: 1 },
      },
    ])
    expect(scenario.approvals).toMatchObject([
      {
        id: "approval-e2e",
        sessionId: "shared-e2e",
        status: "approved",
        resolvedByUserId: USER_ID,
        revision: 2,
      },
    ])

    await createGuestInvitation(page, scenario)

    await page
      .getByRole("region", { name: "Members (2)" })
      .getByRole("button", { name: "Remove", exact: true })
      .click()
    const confirm = page.getByRole("alertdialog", { name: "Remove External Reviewer?" })
    await expect(confirm).toBeVisible()
    expect(scenario.members.map((member) => member.userId)).toEqual([USER_ID, GUEST_ID])
    await confirm.getByRole("button", { name: "Remove", exact: true }).click()
    await expect(page.getByText("External Reviewer")).toHaveCount(0)
    expect(scenario.members.map((member) => member.userId)).toEqual([USER_ID])
  })
})

test("@critical ordinary Send persists once and Request AI references that message", async ({
  page,
}) => {
  const scenario = await installCollabScenario(page)
  await configureStandaloneChat(page)
  await shareFullHistory(page)
  const composer = page.getByRole("textbox", { name: /message/i }).first()
  await composer.fill("Discuss before asking AI")
  await composer.press("Enter")
  await expect
    .poll(() => scenario.events.filter((event) => event.kind === "message.created").length)
    .toBe(3)
  expect(
    scenario.requests.filter(
      (request) => request.method === "POST" && request.pathname.endsWith("/queue")
    )
  ).toHaveLength(0)
  // The server event precedes the visible projection. Let the composer
  // finish the send and regain focus before reopening the summary.
  await expect(page.getByText("Discuss before asking AI", { exact: true }).first()).toBeVisible()
  await expect(composer).toBeEmpty()
  await expect(composer).toBeFocused()
  await openTaskSummary(page)
  await page.getByRole("button", { name: "Request AI", exact: true }).click()
  await expect
    .poll(
      () =>
        scenario.requests.filter(
          (request) => request.method === "POST" && request.pathname.endsWith("/queue")
        ).length
    )
    .toBe(1)
  const message = scenario.events.filter((event) => event.kind === "message.created").at(-1)!
    .payload as { messageId: string }
  expect(scenario.queue.at(-1)?.payload).toMatchObject({ messageId: message.messageId })
  expect(scenario.events.filter((event) => event.kind === "message.created")).toHaveLength(3)
})

test("@critical a second participant joins by invitation and receives the first participant's messages", async ({
  page,
  browser,
  baseURL,
}) => {
  const scenario = await installCollabScenario(page)
  const otherContext = await browser.newContext({
    baseURL,
    locale: "en-US",
    serviceWorkers: "block",
  })
  try {
    const other = await otherContext.newPage()
    await installCollabScenario(other, scenario, GUEST_ID)
    await Promise.all([configureStandaloneChat(page), configureStandaloneChat(other)])
    await shareFullHistory(page)
    await page.getByRole("button", { name: "Open shared conversation controls" }).click()
    const copy = await createGuestInvitation(page, scenario)
    // Exercise manual transfer without touching the host clipboard.
    await page.evaluate(() => {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: async () => {
            throw new DOMException("Clipboard disabled", "NotAllowedError")
          },
        },
      })
    })
    await copy.click()
    const drawer = page.getByRole("dialog", { name: "Shared conversation", exact: true })
    const field = drawer.getByRole("textbox", { name: "Invitation token" })
    await expect(field).toBeVisible()
    const token = await field.inputValue()
    expect(token).toMatch(/^cit_.{28,}$/)
    await page.keyboard.press("Escape")
    await expect(drawer).toBeHidden()
    expect(scenario.members.map((member) => member.userId)).toEqual([USER_ID])
    // ADR-0270 §5 moved the standalone invitation dialog to the command palette.
    await other.keyboard.press("Escape")
    await other.keyboard.press("ControlOrMeta+k")
    const search = other.getByRole("dialog", { name: "Search", exact: true })
    await search.getByRole("combobox").fill("join invitation")
    await search.getByText("Join a conversation by invitation", { exact: true }).click()
    const join = other.getByRole("dialog", { name: "Join shared conversation", exact: true })
    await join.getByLabel("Invitation token").fill(token)
    await join.getByRole("button", { name: "Join shared conversation", exact: true }).click()
    await expect(join).toBeHidden()
    expect(
      scenario.requests.filter((request) => request.pathname.endsWith("/chat-invites/accept"))
    ).toEqual([
      {
        method: "POST",
        pathname: `/v1/orgs/${ORG_ID}/chat-invites/accept`,
        body: { token },
      },
    ])
    expect(scenario.invites).toMatchObject([{ status: "accepted", acceptedByUserId: GUEST_ID }])
    expect(scenario.members).toMatchObject([
      { userId: USER_ID, role: "owner" },
      { userId: GUEST_ID, role: "member", guest: true, sessionId: "shared-e2e" },
    ])
    await openTaskSummary(other)
    await expect(
      other.getByRole("button", { name: "Open shared conversation controls" })
    ).toBeVisible()
    await expect(other.getByRole("status").filter({ hasText: /^Connected$/ })).toBeVisible()
    const composer = page.getByRole("textbox", { name: /message/i }).first()
    await composer.fill("Shared message from the first participant")
    await composer.press("Enter")
    await expect
      .poll(() => scenario.events.filter((event) => event.kind === "message.created").length)
      .toBe(3)
    await expect(
      other.getByText("Shared message from the first participant", { exact: true }).first()
    ).toBeVisible()
    expect(scenario.events.filter((event) => event.kind === "message.created")).toHaveLength(3)

    // Keep the shared tab open while viewing a different local conversation.
    await openPrivateConversation(other, "Private message in a different tab")
    await expect(
      other.getByRole("button", { name: "Open private conversation controls" })
    ).toBeVisible()
    const previousMessages = await readDexieRows<{ id: string }>(other, { table: "messages" })
    await composer.fill("Shared message while the other tab is active")
    await composer.press("Enter")
    // Message payloads are encrypted at rest; observe the durable row addition
    // without bypassing the profile's encryption boundary.
    await expect
      .poll(async () => {
        const messages = await readDexieRows<{ id: string }>(other, { table: "messages" })
        return messages.filter(
          (message) => !previousMessages.some((prior) => prior.id === message.id)
        ).length
      })
      .toBe(1)
    expect(scenario.events.filter((event) => event.kind === "message.created")).toHaveLength(4)
  } finally {
    const other = otherContext.pages()[0]
    try {
      if (other && test.info().status !== test.info().expectedStatus) {
        const tables = ["collabChatSyncStates", "sessions", "messages"]
        const counts = Promise.all(
          tables.map(
            async (table) => [table, (await readDexieRows(other, { table })).length] as const
          )
        ).then(Object.fromEntries, () => "unavailable")
        let timer: ReturnType<typeof setTimeout> | undefined
        const deadline = new Promise<string>((resolve) => {
          timer = setTimeout(() => resolve("timed out"), 1_500)
        })
        const rows = await Promise.race([counts, deadline])
        clearTimeout(timer)
        await test.info().attach("shared-projection-state", {
          body: JSON.stringify({ rows, eventKinds: scenario.events.map((event) => event.kind) }),
          contentType: "application/json",
        })
      }
    } finally {
      await otherContext.close()
    }
  }
})
