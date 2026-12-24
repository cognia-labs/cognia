/**
 * @jest-environment jsdom
 */

import { act, renderHook } from "@testing-library/react"

const mockUseLiveQuery = jest.fn()
jest.mock("dexie-react-hooks", () => ({
  useLiveQuery: (factory: () => unknown, deps: unknown[]) => mockUseLiveQuery(factory, deps),
}))

type JobPredicate = (job: { status: string }) => boolean

const mockToArray = jest.fn()
const mockFilter = jest.fn((_predicate: JobPredicate) => ({ toArray: mockToArray }))
const mockEquals = jest.fn((_key: string) => ({ filter: mockFilter }))
const mockWhere = jest.fn((_index: string) => ({ equals: mockEquals }))
let mockDbEpoch = 0
jest.mock("@/lib/db/schema", () => ({
  getDb: () => ({ connectorInboundJobs: { where: mockWhere } }),
  activeDatabaseEpoch: () => mockDbEpoch,
  onActiveDatabaseChange: () => () => {},
}))

const mockToast = jest.fn()
jest.mock("sonner", () => ({ toast: { error: (...args: unknown[]) => mockToast(...args) } }))
let mockRoute = "local"
const mockCall = jest.fn()
jest.mock("@/lib/connectors/inbox-writes/use-inbox-write-route", () => ({
  useInboxWriteReadiness: () => ({ route: mockRoute, availability: { state: "available" } }),
}))
jest.mock("@/lib/tauri/transport-instance", () => ({
  transport: { call: (...args: unknown[]) => mockCall(...args) },
}))
import { resolveRemoteRecovery } from "@/lib/connectors/inbound-recovery"
import { useInboundRecoveryJobs } from "./use-inbound-recovery-jobs"

beforeEach(() => {
  jest.clearAllMocks()
  mockRoute = "local"
  mockDbEpoch = 0
  mockToArray.mockResolvedValue([])
})

/** Runs the live-query factory the hook handed to dexie-react-hooks. */
async function runFactory(): Promise<unknown> {
  const factory = mockUseLiveQuery.mock.calls.at(-1)![0] as () => Promise<unknown>
  return factory()
}

describe("useInboundRecoveryJobs", () => {
  it("returns an empty array before the query resolves", () => {
    mockUseLiveQuery.mockReturnValue(undefined)
    expect(renderHook(() => useInboundRecoveryJobs("ck")).result.current).toEqual([])
  })

  it("passes rows straight through when epoch and conversationKey match", () => {
    const rows = [{ id: "j1" }]
    mockUseLiveQuery.mockReturnValue({ epoch: 0, conversationKey: "ck", rows })
    expect(renderHook(() => useInboundRecoveryJobs("ck")).result.current).toBe(rows)
  })

  it("drops stale-epoch rows on tick 1 after database switch (Wave 7 #5b)", () => {
    mockDbEpoch = 2
    mockUseLiveQuery.mockReturnValue({ epoch: 1, conversationKey: "ck", rows: [{ id: "old" }] })
    expect(renderHook(() => useInboundRecoveryJobs("ck")).result.current).toEqual([])
  })

  it("queries the conversation for jobs awaiting recovery", async () => {
    mockUseLiveQuery.mockReturnValue({ epoch: 0, conversationKey: "lark:a:c1", rows: [] })
    renderHook(() => useInboundRecoveryJobs("lark:a:c1"))
    await runFactory()

    expect(mockWhere).toHaveBeenCalledWith("conversationKey")
    expect(mockEquals).toHaveBeenCalledWith("lark:a:c1")
    expect(mockToArray).toHaveBeenCalled()

    const predicate = mockFilter.mock.calls[0]![0]
    expect(predicate({ status: "recovery_required" })).toBe(true)
    expect(predicate({ status: "done" })).toBe(false)
  })

  // The non-conversation Inbox routes mount the notice area unconditionally.
  it("skips the query entirely without a conversation key", async () => {
    mockUseLiveQuery.mockReturnValue({ epoch: 0, conversationKey: "", rows: [] })
    renderHook(() => useInboundRecoveryJobs(undefined))
    await expect(runFactory()).resolves.toEqual({ epoch: 0, conversationKey: "", rows: [] })
    expect(mockWhere).not.toHaveBeenCalled()
  })

  it("re-subscribes when the conversation or database epoch changes", () => {
    mockUseLiveQuery.mockReturnValue({ epoch: 0, conversationKey: "a", rows: [] })
    const { rerender } = renderHook(({ ck }) => useInboundRecoveryJobs(ck), {
      initialProps: { ck: "a" },
    })
    expect(mockUseLiveQuery.mock.calls.at(-1)![1]).toEqual(["a", 0, false, 0, true])
    rerender({ ck: "b" })
    expect(mockUseLiveQuery.mock.calls.at(-1)![1]).toEqual(["b", 0, false, 0, true])
  })
})

it("reads recovery from the active Host, again after a decision", async () => {
  mockRoute = "remote"
  const job = { id: "job", sourceMessageId: "m", conversationKey: "room", updatedAt: 123 }
  mockUseLiveQuery.mockReturnValue({ epoch: 0, conversationKey: "room", rows: [{ id: "local" }] })
  mockCall.mockResolvedValueOnce({ jobs: [job] }).mockResolvedValueOnce({ changed: true })
  const { result } = renderHook(() => useInboundRecoveryJobs("room"))
  expect(result.current).toEqual([])
  expect(await runFactory()).toMatchObject({ remote: true, rows: [job] })
  expect(mockCall).toHaveBeenCalledWith("connector_inbound_recovery_get", {
    conversationKey: "room",
  })
  expect(mockWhere).not.toHaveBeenCalled()
  expect(mockUseLiveQuery.mock.calls.at(-1)![1]).toEqual(["room", 0, true, 0, true])
  await act(async () => {
    await resolveRemoteRecovery(job, "dismiss")
  })
  expect(mockUseLiveQuery.mock.calls.at(-1)![1]).toEqual(["room", 0, true, 1, true])
})

it("reports a failed Host read without exposing unrelated local jobs", async () => {
  mockRoute = "remote"
  mockCall.mockRejectedValueOnce(new Error("offline"))
  renderHook(() => useInboundRecoveryJobs("room"))
  expect(await runFactory()).toMatchObject({ remote: true, rows: [] })
  expect(mockWhere).not.toHaveBeenCalled()
  expect(mockToast).toHaveBeenCalledWith(
    "Couldn't load conversations. Try again.",
    expect.anything()
  )
})
