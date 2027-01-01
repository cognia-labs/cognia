/** @jest-environment jsdom */

import { act, renderHook, waitFor } from "@testing-library/react"

const mockContext = jest.fn()
jest.mock("@/lib/collab/runtime-client", () => ({
  resolveCurrentCollabContext: () => mockContext(),
}))
const mockOpen = jest.fn()
jest.mock("@/lib/collab/open-shared-session", () => ({
  openAcceptedSharedSession: (...args: unknown[]) => mockOpen(...args),
}))

import { CollabError } from "@/lib/collab/client"
import { noteCollabChatMembership, sharedChatCacheKey } from "@/lib/db/collab-chat-mirror"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { useJoinedSharedRooms } from "./use-joined-shared-rooms"

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
afterAll(dbFixture.dispose)

const client = { baseUrl: "https://collab.test" }
const room = {
  key: sharedChatCacheKey("org_1", "room_1", client.baseUrl),
  sharedSessionId: "room_1",
  inviteId: "inv_1",
}

beforeEach(async () => {
  jest.clearAllMocks()
  await dbFixture.restore()
  mockContext.mockResolvedValue({ orgId: "org_1", client })
})

it("lists a joined conversation until it has loaded", async () => {
  await noteCollabChatMembership("other", "org_1", { ended: "left" })
  const { result } = renderHook(() => useJoinedSharedRooms(jest.fn()))
  await act(() =>
    noteCollabChatMembership(room.key, "org_1", {
      joined: { sharedSessionId: room.sharedSessionId, inviteId: room.inviteId },
    })
  )
  await waitFor(() => expect(result.current.rooms).toEqual([room]))
  await act(() => noteCollabChatMembership(room.key, "org_1", {}))
  await waitFor(() => expect(result.current.rooms).toEqual([]))
})

it("only loads it, and does not accept the invite again", async () => {
  const switchToDm = jest.fn()
  const { result } = renderHook(() => useJoinedSharedRooms(switchToDm))
  let outcome
  await act(async () => {
    outcome = await result.current.load(room)
  })
  expect(outcome).toBe("opened")
  expect(mockOpen).toHaveBeenCalledWith({
    client,
    orgId: "org_1",
    sharedSessionId: "room_1",
    switchToDm,
  })
  expect(result.current.loading).toBeNull()
})

it.each([
  ["failed", new TypeError("Failed to fetch")],
  ["lost", new CollabError(404, "not found")],
])("tells a conversation that is %s from the others", async (expected, error) => {
  mockOpen.mockRejectedValueOnce(error)
  const { result } = renderHook(() => useJoinedSharedRooms(jest.fn()))
  let outcome
  await act(async () => {
    outcome = await result.current.load(room)
  })
  expect(outcome).toBe(expected)
})

it.each([
  ["nobody is signed in", null],
  ["another organization is", { orgId: "org_2", client }],
  ["another server is", { orgId: "org_1", client: { baseUrl: "https://else.test" } }],
])("asks no server when %s", async (_name, context) => {
  mockContext.mockResolvedValue(context)
  const { result } = renderHook(() => useJoinedSharedRooms(jest.fn()))
  let outcome
  await act(async () => {
    outcome = await result.current.load(room)
  })
  expect(outcome).toBe("elsewhere")
  expect(mockOpen).not.toHaveBeenCalled()
})
