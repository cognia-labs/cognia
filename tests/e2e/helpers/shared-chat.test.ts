import type { Page, Route } from "@playwright/test"
import {
  installCollabScenario,
  seedGuestRequests,
  BASE_URL,
  GUEST_ID,
  ORG_ID,
  USER_ID,
  type CollabScenario,
} from "./shared-chat"

const room = `/v1/orgs/${ORG_ID}/chat-sessions/shared-e2e`
const accept = `/v1/orgs/${ORG_ID}/chat-invites/accept`

async function participant(existing?: CollabScenario, userId = USER_ID) {
  let handler!: (route: Route) => Promise<unknown>
  const send = jest.fn()
  const page = {
    addInitScript: jest.fn(),
    routeWebSocket: jest.fn((_url, connect) => connect({ send, onClose: jest.fn() })),
    route: jest.fn((_url, callback) => {
      handler = callback
    }),
  } as unknown as Page
  const scenario = await installCollabScenario(page, existing, userId)
  async function request(path: string, method = "GET", body?: unknown) {
    const fulfill = jest.fn().mockResolvedValue(undefined)
    await handler({
      request: () => ({
        url: () => `${BASE_URL}${path}`,
        method: () => method,
        postData: () => (body ? JSON.stringify(body) : null),
        postDataJSON: () => body,
      }),
      fulfill,
    } as unknown as Route)
    return JSON.parse(fulfill.mock.calls[0][0].body)
  }
  return { request, scenario, send }
}

test("mock collaboration retains cursor history and separates messages from AI requests", async () => {
  const { request, scenario } = await participant()
  await request("/chat-sessions", "POST", { title: "Shared", importing: true })
  const imported = await request("/chat-sessions/shared-e2e/import", "POST", {
    events: [{ kind: "message.created", operationId: "import", payload: { messageId: "before" } }],
  })
  expect(imported).toMatchObject([{ sequence: 1, operationId: "import" }])
  await request("/chat-sessions/shared-e2e", "PATCH", { status: "active" })
  expect(await request("/chat-sessions/shared-e2e/import", "POST", { events: [] })).toMatchObject({
    code: "CONFLICT",
  })
  expect(await request("/chat-sessions")).toHaveLength(1)
  expect((await request("/health")).features).toContain("shared-chat-execution-v2")
  const event = await request("/events", "POST", {
    kind: "message.created",
    operationId: "once",
    payload: { messageId: "message", parts: [{ type: "text", text: "hello" }] },
  })
  expect(await request("/events?afterSequence=0")).toEqual([...imported, event])
  expect(await request("/events?afterSequence=1")).toEqual([event])
  expect(await request("/events?afterSequence=2")).toEqual([])
  const before = scenario.queue.length
  await request("/queue", "POST", { payload: { messageId: "message" }, operationId: "request" })
  expect(scenario.queue).toHaveLength(before + 1)
  expect(scenario.events).toHaveLength(2)
})

test("from-now opens an active room that accepts no history import", async () => {
  const { request, scenario } = await participant()
  expect(
    await request("/chat-sessions", "POST", { title: "Shared", importing: false })
  ).toMatchObject({
    status: "active",
  })
  expect(await request(`${room}/import`, "POST", { events: [] })).toMatchObject({
    code: "CONFLICT",
  })
  expect(scenario.events).toEqual([])
})

test("a guest joins through one pending invitation and keeps one membership", async () => {
  const { request, scenario } = await participant()
  const guest = await participant(scenario, GUEST_ID)
  await request("/chat-sessions", "POST", { title: "Shared", importing: false })
  expect(await guest.request("/chat-sessions")).toEqual([])
  await request(`${room}/events`, "POST", {
    kind: "message.created",
    operationId: "before-join",
    payload: {},
  })
  expect(guest.send).not.toHaveBeenCalled()
  expect(await guest.request(`${room}/events`)).toMatchObject({ error: "not found" })
  const { token, invite } = await request(`${room}/invites`, "POST", {
    role: "member",
    guest: true,
    expiresAt: Date.now() + 60_000,
  })
  expect(await guest.request(accept, "POST", { token: "unissued" })).toMatchObject({
    error: "expired or revoked",
  })
  expect(scenario.invites).toEqual([invite])
  expect(await guest.request(accept, "POST", { token })).toMatchObject({
    invite: { id: invite.id, status: "accepted", acceptedByUserId: GUEST_ID },
    membership: { userId: GUEST_ID, role: "member", guest: true },
  })
  expect(await guest.request("/chat-sessions")).toEqual([scenario.session])
  expect(await guest.request(accept, "POST", { token })).toMatchObject({
    error: "expired or revoked",
  })
  expect(scenario.members.map((member) => member.userId)).toEqual([USER_ID, GUEST_ID])
  await request(`${room}/events`, "POST", {
    kind: "message.created",
    operationId: "after-join",
    payload: {},
  })
  expect(guest.send).toHaveBeenCalledTimes(1)
  expect(JSON.parse(guest.send.mock.calls[0][0])).toMatchObject({ operationId: "after-join" })
})

test.each(["approved", "denied"])(
  "an approval keeps its identity and resolves once as %s",
  async (status) => {
    const { request, scenario } = await participant()
    await request("/chat-sessions", "POST", { title: "Shared", importing: false })
    seedGuestRequests(scenario)
    const path = `${room}/approvals/approval-e2e`
    const body = { status, baseRevision: 1 }
    expect(await request(path + "-missing", "PATCH", body)).toMatchObject({ error: "not found" })
    expect(await request(path.replace("shared-e2e", "other"), "PATCH", body)).toMatchObject({
      error: "not found",
    })
    expect(await request(path, "PATCH", { ...body, baseRevision: 0 })).toMatchObject({
      error: "conflict",
    })
    expect(scenario.approvals).toMatchObject([{ status: "pending", revision: 1 }])
    const resolved = await request(path, "PATCH", body)
    expect(resolved).toMatchObject({
      id: "approval-e2e",
      sessionId: "shared-e2e",
      action: "delete production artifact",
      status,
      resolvedByUserId: USER_ID,
      revision: 2,
    })
    expect(await request(path, "PATCH", { ...body, baseRevision: 2 })).toMatchObject({
      error: "conflict",
      authoritative: resolved,
    })
    expect(await request(`${room}/approvals`)).toEqual([resolved])
  }
)
