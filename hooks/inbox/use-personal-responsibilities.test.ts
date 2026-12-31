/**
 * @jest-environment jsdom
 */
import { createRecreatedDbTestFixture } from "@/lib/db/test-fixture"
import { act, renderHook, waitFor } from "@testing-library/react"
import { AccountContentCipher, activateAccountContentCipher } from "@/lib/accounts/content-cipher"
import { resetAttentionForTests } from "@/lib/attention/attention-store"
import { __setInboxWriteRouteDepsForTests } from "@/lib/connectors/inbox-writes/route"
import { activateAccountDatabase, clearAccountDatabaseSelection, getDb } from "@/lib/db/schema"
import { setTransport, transport } from "@/lib/tauri/transport-instance"
import { setActiveRemoteTransport } from "@/lib/tauri/transport-routing"
import { useRemoteHostStore } from "@/stores/remote-host/remote-host-store"
import {
  usePersonalResponsibilities,
  usePersonalResponsibilityCount,
} from "./use-personal-responsibilities"

const dbFixture = createRecreatedDbTestFixture({ seeded: false })
beforeAll(dbFixture.initialize)
afterAll(dbFixture.dispose)
beforeEach(async () => {
  resetAttentionForTests()
  useRemoteHostStore.setState({ activeHostId: null })
  await dbFixture.restore()
})

const useBoth = () => ({
  list: usePersonalResponsibilities(),
  count: usePersonalResponsibilityCount(),
})

it("lists what waits on the person and counts the same list", async () => {
  const now = Date.now()
  await getDb().connectorDrafts.put({
    id: "d",
    conversationKey: "telegram:t1:chat1",
    sessionId: "s",
    segments: [{ type: "text", text: "Hello" }],
    status: "pending",
    createdAt: now,
    updatedAt: now,
  })
  const { result, unmount } = renderHook(useBoth)
  expect(result.current.list.loading).toBe(true)
  await waitFor(() => expect(result.current.list.loading).toBe(false))
  expect(result.current.list.items.map((item) => item.id)).toEqual(["draft:d"])
  expect(result.current.list.countsByKind.outbound_draft).toBe(1)
  expect(result.current.list.gaps).toEqual([])
  expect(result.current.count).toBe(1)

  await act(async () => {
    await getDb().connectorDrafts.update("d", { status: "approved" })
  })
  await waitFor(() => expect(result.current.count).toBe(0))
  unmount()
})

it("shows nothing of the previous account the moment another is chosen (F28, A5)", async () => {
  const [accountA, accountB] = ["needs-me-a", "needs-me-b"]
  const now = Date.now()
  activateAccountDatabase(accountA)
  const dbA = getDb()
  activateAccountContentCipher(await AccountContentCipher.createForTesting(accountA, dbA.name))
  await dbA.conversationOverrides.put({
    id: "co",
    conversationKey: "lark:b1:c1",
    sessionId: "s",
    nextResponseDueAt: now - 120_000,
    createdAt: now,
    updatedAt: now,
  })
  await dbA.executionRunInterrupts.put({
    id: "int-a",
    runId: "run-a",
    type: "tool_approval",
    status: "pending",
    title: "Account A secret",
    createdAt: now,
    expiresAt: now + 60_000,
  })
  const { result, unmount } = renderHook(usePersonalResponsibilities)
  await waitFor(() =>
    expect(result.current.items.map((item) => item.id).sort()).toEqual([
      "hitl:run:int-a",
      "sla:lark:b1:c1",
    ])
  )

  const cipherB = await AccountContentCipher.createForTesting(
    accountB,
    `cognia-account-${accountB}-encrypted-v1`
  )
  act(() => {
    activateAccountDatabase(accountB)
    activateAccountContentCipher(cipherB)
  })
  expect(result.current.items).toEqual([])
  await waitFor(() => expect(result.current.loading).toBe(false))
  expect(result.current.items).toEqual([])

  unmount()
  await getDb()
    .delete()
    .catch(() => undefined)
  activateAccountDatabase(accountA)
  await getDb()
    .delete()
    .catch(() => undefined)
  clearAccountDatabaseSelection()
})

it("follows the Host this device drives, and drops the last one's rows at once", async () => {
  const restoreRoute = __setInboxWriteRouteDepsForTests({
    isRemoteHostActive: () => true,
    hasConnectorRuntime: () => false,
  })
  const originalTransport = transport
  let answer: () => unknown = () => ({ items: [approval("host-a")] })
  const approval = (interruptId: string) => ({
    interruptId,
    runId: "r",
    type: "tool_approval",
    title: interruptId,
    runTitle: "Run",
    runKind: "agent-turn",
    createdAt: 100,
    expiresAt: Date.now() + 60_000,
  })
  const call = jest.fn(async (command: string) => {
    if (command === "radar_suggestion_list") return { suggestions: [], more: false }
    if (command !== "execution_run_approval_list") throw new Error("unknown command")
    return answer()
  })
  const link = () => ({
    kind: "companion" as const,
    call,
    subscribe: () => () => {},
    subscribeConnectionState: () => () => {},
    connectionState: () => "online" as const,
  })
  const ids = () => result.current.list.items.map((item) => item.id)
  const approvalReads = () =>
    call.mock.calls.filter(([command]) => command === "execution_run_approval_list").length
  setTransport(link() as never)
  useRemoteHostStore.setState({ activeHostId: "host-a" })
  const { result, unmount } = renderHook(useBoth)
  try {
    await waitFor(() => expect(ids()).toEqual(["hitl:run:host-a"]))
    expect(result.current.count).toBe(1)
    // The badge and the page read the Host once between them.
    expect(approvalReads()).toBe(1)

    answer = () => {
      throw new Error("unreachable")
    }
    act(() => useRemoteHostStore.setState({ activeHostId: "host-b" }))
    expect(ids()).toEqual([])
    await waitFor(() =>
      expect(result.current.list.gaps).toEqual([{ source: "approvals", reason: "failed" }])
    )
    expect(ids()).toEqual([])

    // Reconnecting to the same Host swaps the link only.
    answer = () => ({ items: [approval("host-b")] })
    act(() => setActiveRemoteTransport(link() as never))
    await waitFor(() => expect(ids()).toEqual(["hitl:run:host-b"]))
    expect(result.current.list.gaps).toEqual([])
    unmount()
  } finally {
    setActiveRemoteTransport(null)
    setTransport(originalTransport)
    restoreRoute()
  }
})
