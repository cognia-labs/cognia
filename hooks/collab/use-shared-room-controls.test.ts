/** @jest-environment jsdom */

import { act, renderHook, waitFor } from "@testing-library/react"
import type { SessionEventKind, SessionRole } from "@cognia/agent-config-types"

import { CollabError } from "@/lib/collab/client"
import type { CurrentCollabContext } from "@/lib/collab/runtime-client"
import {
  appendCollabChatEvents,
  putCollabChatSyncState,
  sharedChatCacheKey,
} from "@/lib/db/collab-chat-mirror"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { useSharedRoomControls } from "./use-shared-room-controls"

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)

const BASE = "https://collab.test"
const KEY = sharedChatCacheKey("org_1", "room_1", BASE)

const member = (userId: string, role: SessionRole) => ({
  sessionId: "room_1",
  userId,
  role,
  approver: false,
  guest: false,
  createdAt: 1,
  updatedAt: 1,
})

function createClient(role: SessionRole = "owner", orgRole = "member") {
  return {
    baseUrl: BASE,
    getSharedSession: jest.fn(async () => ({ id: "room_1", policyRevision: 1, revision: 1 })),
    listSessionMembers: jest.fn(async () => [member("me", role)]),
    listSessionApprovals: jest.fn(async () => []),
    getActiveSessionRunLease: jest.fn(async () => null),
    listSessionRunQueue: jest.fn(async () => []),
    myMemberships: jest.fn(async () => ({ orgRole })),
    listSessionInvites: jest.fn(async () => []),
    listSessionAuthorizationAudit: jest.fn(async () => []),
    listSessionBreakGlassGrants: jest.fn(async () => []),
  }
}
type Client = ReturnType<typeof createClient>

const contextFor = (client: Client) =>
  ({ orgId: "org_1", userId: "me", client }) as unknown as CurrentCollabContext

/** How often each part was asked for, parts never asked for left out. */
const requests = (client: Client) =>
  Object.fromEntries(
    Object.entries(client).flatMap(([name, method]) =>
      typeof method !== "string" && method.mock.calls.length
        ? [[name, method.mock.calls.length]]
        : []
    )
  )

const sync = (policyRevision: number, connected = true) =>
  putCollabChatSyncState({
    sessionId: KEY,
    orgId: "org_1",
    lastSequence: 0,
    policyRevision,
    connected,
    updatedAt: Date.now(),
  })

let sequence = 0
const receive = (kind: SessionEventKind) =>
  act(async () => {
    sequence += 1
    await appendCollabChatEvents([
      {
        id: `${KEY}:event:${sequence}`,
        sessionId: KEY,
        orgId: "org_1",
        sequence,
        kind,
        actor: { kind: "human", id: "other" },
        payload: {},
        createdAt: sequence,
        operationId: `op_${sequence}`,
        fetchedAt: 1,
      },
    ])
    await new Promise((resolve) => setTimeout(resolve, 20))
  })

async function open(client: Client, asleep = false) {
  const context = contextFor(client)
  const view = renderHook(() => useSharedRoomControls(context, "room_1", asleep))
  await waitFor(() => expect(view.result.current.loading).toBe(false))
  await act(() => new Promise((resolve) => setTimeout(resolve, 20)))
  return view
}

beforeEach(async () => {
  sequence = 0
  await sync(1)
})

const EVERYTHING_ONCE = {
  getSharedSession: 1,
  listSessionMembers: 1,
  listSessionApprovals: 1,
  getActiveSessionRunLease: 1,
  listSessionRunQueue: 1,
  myMemberships: 1,
  listSessionInvites: 1,
  listSessionAuthorizationAudit: 1,
}

it("asks for each part once when it opens (C09)", async () => {
  const client = createClient()
  const { result } = await open(client)
  expect(requests(client)).toEqual(EVERYTHING_ONCE)
  expect(result.current.me?.role).toBe("owner")
  expect(result.current.may("session.manageMembers")).toBe(true)
  expect(result.current).toMatchObject({ failed: false, accessLost: false, isOrgAdmin: false })
})

it("asks a viewer's server for nothing a viewer may not read", async () => {
  const client = createClient("viewer")
  await open(client)
  expect(requests(client)).not.toHaveProperty("listSessionInvites")
  expect(requests(client)).not.toHaveProperty("listSessionAuthorizationAudit")
})

it("offers open emergency access to an organization admin, and survives its refusal", async () => {
  const client = createClient("viewer", "admin")
  client.listSessionBreakGlassGrants.mockRejectedValueOnce(new CollabError(403, "forbidden"))
  const { result } = await open(client)
  expect(client.listSessionBreakGlassGrants).toHaveBeenCalledTimes(1)
  expect(result.current).toMatchObject({ isOrgAdmin: true, failed: false })
  expect(result.current.grants.value).toEqual([])
})

it.each<[SessionEventKind, (keyof Client)[]]>([
  ["message.created", []],
  ["run.queued", ["getActiveSessionRunLease", "listSessionRunQueue"]],
  ["approval.requested", ["listSessionApprovals", "listSessionAuthorizationAudit"]],
  ["session.archived", ["getSharedSession"]],
])("asks again after %s only for what it changed (C09)", async (kind, changed) => {
  const client = createClient()
  await open(client)
  await receive(kind)
  expect(requests(client)).toEqual({
    ...EVERYTHING_ONCE,
    ...Object.fromEntries(changed.map((name) => [name, 2])),
  })
})

it("follows the verdicts an asleep room records for each message", async () => {
  const client = createClient()
  await open(client, true)
  await receive("message.created")
  expect(requests(client)).toEqual({ ...EVERYTHING_ONCE, listSessionAuthorizationAudit: 2 })
})

it("reads membership and settings again when the policy moved without an event", async () => {
  const client = createClient()
  await open(client)
  await act(async () => {
    await sync(2)
    await new Promise((resolve) => setTimeout(resolve, 20))
  })
  expect(requests(client)).toEqual({
    ...EVERYTHING_ONCE,
    getSharedSession: 2,
    listSessionMembers: 2,
    listSessionInvites: 2,
    listSessionAuthorizationAudit: 2,
  })
})

it("shows the newest answer when the first request is the last to return (C09)", async () => {
  const client = createClient()
  let answerFirst!: (rows: ReturnType<typeof member>[]) => void
  client.listSessionMembers
    .mockImplementationOnce(() => new Promise((resolve) => (answerFirst = resolve)))
    .mockResolvedValueOnce([member("me", "owner"), member("other", "maintainer")])
  const context = contextFor(client)
  const { result } = renderHook(() => useSharedRoomControls(context, "room_1", false))
  await waitFor(() => expect(client.listSessionMembers).toHaveBeenCalledTimes(1))
  // The membership changed while the first request was on its way.
  await act(() => sync(2))
  await waitFor(() => expect(result.current.members.value).toHaveLength(2))
  await act(async () => answerFirst([member("me", "owner"), member("other", "viewer")]))
  expect(result.current.members.value?.[1].role).toBe("maintainer")
})

it("says the access is gone when the server refuses the room", async () => {
  const client = createClient()
  client.getSharedSession.mockRejectedValue(new CollabError(404, "not found"))
  const { result } = await open(client)
  expect(result.current.accessLost).toBe(true)
})

it("asks again only for what failed", async () => {
  const client = createClient()
  client.listSessionRunQueue.mockRejectedValueOnce(new TypeError("Failed to fetch"))
  const { result } = await open(client)
  expect(result.current.failed).toBe(true)
  act(() => result.current.retry())
  await waitFor(() => expect(result.current.failed).toBe(false))
  expect(requests(client)).toEqual({ ...EVERYTHING_ONCE, listSessionRunQueue: 2 })
})

it("still shows the room when the local mirror cannot be read", async () => {
  jest.spyOn(console, "warn").mockImplementation(() => undefined)
  jest.spyOn(getDb().collabChatSyncStates, "get").mockRejectedValue(new Error("db closed"))
  try {
    const { result } = await open(createClient())
    expect(result.current.session.value).toMatchObject({ id: "room_1" })
  } finally {
    jest.restoreAllMocks()
  }
})

it("asks for nothing while the panel is closed", async () => {
  const client = createClient()
  const context = contextFor(client)
  const { rerender, result } = renderHook(
    ({ open }: { open: boolean }) => useSharedRoomControls(open ? context : null, "room_1", false),
    { initialProps: { open: true } }
  )
  await waitFor(() => expect(result.current.loading).toBe(false))
  rerender({ open: false })
  await act(() => sync(2))
  await receive("run.queued")
  expect(client.listSessionRunQueue).toHaveBeenCalledTimes(1)
})
