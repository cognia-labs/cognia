/**
 * @jest-environment jsdom
 */

import { act, renderHook } from "@testing-library/react"

const mockUseLiveQuery = jest.fn()
jest.mock("dexie-react-hooks", () => ({
  useLiveQuery: (factory: () => unknown, deps: unknown[]) => mockUseLiveQuery(factory, deps),
}))

const mockToArray = jest.fn()
const mockJobs = jest.fn((_conversationKey: string, _status: string) => ({ toArray: mockToArray }))
jest.mock("@/lib/db/connector-inbound-jobs", () => ({
  conversationInboundJobs: (conversationKey: string, status: string) =>
    mockJobs(conversationKey, status),
  listFailedWorkflowHandOffs: async () => [],
}))
let mockDbEpoch = 0
jest.mock("@/lib/db/schema", () => ({
  getDb: jest.fn(),
  activeDatabaseEpoch: () => mockDbEpoch,
  onActiveDatabaseChange: () => () => {},
}))

const mockToast = jest.fn()
jest.mock("sonner", () => ({ toast: { error: (...args: unknown[]) => mockToast(...args) } }))
let mockRoute = "local"
let mockAvailability = "available"
const mockCall = jest.fn()
jest.mock("@/lib/connectors/inbox-writes/use-inbox-write-route", () => ({
  useInboxWriteReadiness: () => ({ route: mockRoute, availability: { state: mockAvailability } }),
}))
jest.mock("@/lib/tauri/transport-instance", () => ({
  transport: { call: (...args: unknown[]) => mockCall(...args) },
}))
import { resolveRemoteRecovery } from "@/lib/connectors/inbound-recovery"
import { useInboundRecoveryJobs } from "./use-inbound-recovery-jobs"

beforeEach(() => {
  jest.clearAllMocks()
  mockRoute = "local"
  mockAvailability = "available"
  mockDbEpoch = 0
  mockToArray.mockResolvedValue([])
})

/** Runs the live-query factory the hook handed to dexie-react-hooks. */
async function runFactory(): Promise<unknown> {
  const factory = mockUseLiveQuery.mock.calls.at(-1)![0] as () => Promise<unknown>
  return factory()
}

/** What the hook returns once `value` is what its query last gave. */
const read = (value: unknown, conversationKey: string | undefined = "ck") => {
  mockUseLiveQuery.mockReturnValue(value)
  return renderHook(() => useInboundRecoveryJobs(conversationKey)).result.current
}

describe("useInboundRecoveryJobs", () => {
  it("is loading before the query resolves, which is not an empty list", () => {
    expect(read(undefined)).toEqual({ state: "loading", jobs: [] })
  })

  it("passes on what was read about this conversation of this account", () => {
    const answer = { scope: "0|false|ck", state: "ready", jobs: [{ id: "j1" }] }
    expect(read(answer)).toBe(answer)
  })

  it("drops the last account's rows on tick 1 after database switch (Wave 7 #5b)", () => {
    mockDbEpoch = 2
    expect(read({ scope: "1|false|ck", state: "ready", jobs: [{ id: "old" }] })).toEqual({
      state: "loading",
      jobs: [],
    })
  })

  it("queries the conversation for jobs awaiting recovery", async () => {
    read(undefined, "lark:a:c1")
    expect(await runFactory()).toEqual({ scope: "0|false|lark:a:c1", state: "ready", jobs: [] })

    expect(mockJobs).toHaveBeenCalledWith("lark:a:c1", "recovery_required")
    expect(mockToArray).toHaveBeenCalled()
  })

  // The non-conversation Inbox routes mount the notice area unconditionally.
  it("skips the query entirely without a conversation key", async () => {
    expect(read(undefined, "")).toEqual({ state: "ready", jobs: [] })
    await expect(runFactory()).resolves.toBeUndefined()
    expect(mockJobs).not.toHaveBeenCalled()
  })

  it("re-subscribes when the conversation changes", () => {
    mockUseLiveQuery.mockReturnValue(undefined)
    const { rerender } = renderHook(({ ck }) => useInboundRecoveryJobs(ck), {
      initialProps: { ck: "a" },
    })
    expect(mockUseLiveQuery.mock.calls.at(-1)![1]).toEqual(["0|false|a", 0, true])
    rerender({ ck: "b" })
    expect(mockUseLiveQuery.mock.calls.at(-1)![1]).toEqual(["0|false|b", 0, true])
  })
})

it("reads recovery from the active Host, again after a decision", async () => {
  mockRoute = "remote"
  const job = { id: "job", sourceMessageId: "m", conversationKey: "room", updatedAt: 123 }
  mockCall.mockResolvedValueOnce({ jobs: [job] }).mockResolvedValueOnce({ changed: true })
  // What this device keeps itself says nothing about the Host.
  expect(read({ scope: "0|false|room", state: "ready", jobs: [{ id: "local" }] }, "room")).toEqual({
    state: "loading",
    jobs: [],
  })
  expect(await runFactory()).toEqual({ scope: "0|true|room", state: "ready", jobs: [job] })
  expect(mockCall).toHaveBeenCalledWith("connector_inbound_recovery_get", {
    conversationKey: "room",
  })
  expect(mockJobs).not.toHaveBeenCalled()
  expect(mockUseLiveQuery.mock.calls.at(-1)![1]).toEqual(["0|true|room", 0, true])
  await act(async () => {
    await resolveRemoteRecovery(job, "dismiss")
  })
  expect(mockUseLiveQuery.mock.calls.at(-1)![1]).toEqual(["0|true|room", 1, true])
})

// D09: a read that failed looked like a conversation with nothing to recover.
it("tells a failed Host read from an empty one, and keeps what it knew", async () => {
  mockRoute = "remote"
  const job = { id: "job", sourceMessageId: "m", conversationKey: "room", updatedAt: 123 }
  read(undefined, "room")
  mockCall.mockRejectedValueOnce(new Error("offline"))
  expect(await runFactory()).toEqual({ scope: "0|true|room", state: "failed", jobs: [] })
  expect(mockJobs).not.toHaveBeenCalled()
  expect(mockToast).toHaveBeenCalledWith(
    "Couldn't load conversations. Try again.",
    expect.anything()
  )
  mockCall.mockResolvedValueOnce({ jobs: [job] }).mockRejectedValueOnce(new Error("offline"))
  await runFactory()
  expect(await runFactory()).toEqual({ scope: "0|true|room", state: "failed", jobs: [job] })
})

it("says when the Host cannot be asked", async () => {
  mockRoute = "remote"
  mockAvailability = "unavailable"
  expect(read(undefined, "room")).toEqual({ state: "unavailable", jobs: [] })
  await expect(runFactory()).resolves.toBeUndefined()
  expect(mockCall).not.toHaveBeenCalled()
})
