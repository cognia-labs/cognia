/** @jest-environment jsdom */

import "fake-indexeddb/auto"

import { __resetDbForTesting, getDb } from "@/lib/db/schema"
import { getItemMigration, latestItemMigration, putItemMigration } from "@/lib/db/item-migrations"
import { withNamedLock } from "@/lib/locks/named-lock"
import { __resetManagementChannelsForTests } from "@/lib/remote-host/management-channel"
import type { RemoteHostTarget } from "@/lib/remote-host/target-transport"
import { HostConsentRequiredError } from "@/lib/tauri/admin-lease"
import type { Transport } from "@/lib/tauri/transport-types"
import type { ItemOwner } from "@cognia/plugin-contract/types/placement/item-owner"

import type { HostFacts } from "./host-facts"
import type { LoadedItem } from "./items"
import {
  finishPendingTakeBack,
  MIGRATION_LEASE_OPERATIONS,
  MIGRATION_LEASE_TTL_SECONDS,
  moveItems,
  requestMigrationLease,
  resumeMove,
  takeBackItem,
  type MigrationServiceDeps,
} from "./service"

const mockCreate = jest.fn()
const mockPlace = jest.fn()
const mockStatus = jest.fn()
const mockSetOwner = jest.fn()
const mockSetCompanionOwner = jest.fn()
const mockArm = jest.fn()
const mockRemove = jest.fn()
const companionCalls: string[] = []
jest.mock("./items", () => ({
  ...jest.requireActual("./items"),
  createOnHost: (...args: unknown[]) => mockCreate(...args),
  placeWorkspacesFor: (...args: unknown[]) => mockPlace(...args),
  remoteStatus: (...args: unknown[]) => mockStatus(...args),
  setLocalOwner: (...args: unknown[]) => mockSetOwner(...args),
  armOnHost: (...args: unknown[]) => mockArm(...args),
  removeFromHost: (...args: unknown[]) => mockRemove(...args),
  createCompanionOnHost: async (companion: { id: string }) => {
    companionCalls.push(`create:${companion.id}`)
  },
  setCompanionOwner: async (
    companion: { id: string },
    owner: unknown,
    status?: string,
    stats?: unknown,
    ...rest: unknown[]
  ) => {
    await mockSetCompanionOwner(companion.id, owner, status, stats, ...rest)
    companionCalls.push(`owner:${companion.id}:${owner ? "remote" : "here"}:${status ?? ""}`)
  },
  armCompanionOnHost: async (companion: { id: string }) => {
    companionCalls.push(`arm:${companion.id}`)
  },
}))
const mockCheck = jest.fn()
jest.mock("./preflight", () => ({
  ...jest.requireActual("./preflight"),
  preflightItems: (...args: unknown[]) => mockCheck(...args),
}))

const HOST = "mini"
const OP = "123e4567-e89b-42d3-a456-426614174000"
const moved: ItemOwner = {
  kind: "remote-host",
  hostId: HOST,
  hostLabel: "Mac mini",
  remoteItemId: "task-1",
  operationId: OP,
  movedAt: 1,
}

let owner: ItemOwner | undefined
const call = jest.fn()

function deps(overrides: Partial<MigrationServiceDeps> = {}): MigrationServiceDeps {
  const transport: Transport = { call: call as never, subscribe: jest.fn(() => () => undefined) }
  return {
    channel: {
      openTarget: async () =>
        ({
          host: { id: HOST, label: "Mac mini", config: { deviceId: "d" } },
          transport,
          close: jest.fn(),
        }) as unknown as RemoteHostTarget,
    },
    facts: () => ({}) as HostFacts,
    load: async (ref) =>
      ({
        kind: ref.kind,
        id: ref.id,
        label: "Morning digest",
        localStatus: "active",
        ...(owner ? { owner } : {}),
      }) as LoadedItem,
    now: () => 100,
    newOperationId: () => OP,
    sourceLabel: () => "Work laptop",
    ...overrides,
  }
}

function ready(id = "task-1") {
  return {
    item: { kind: "scheduled-task", id },
    label: "Morning digest",
    localStatus: "active",
    ready: true,
    blockers: [],
    notes: [],
    plugins: [],
    checkedAt: 1,
  }
}

beforeEach(async () => {
  __resetDbForTesting()
  __resetManagementChannelsForTests()
  await getDb().itemMigrations.clear()
  owner = undefined
  for (const mock of [
    mockCreate,
    mockPlace,
    mockStatus,
    mockSetOwner,
    mockSetCompanionOwner,
    mockArm,
    mockRemove,
    mockCheck,
    call,
  ]) {
    mock.mockReset()
  }
  companionCalls.length = 0
  mockStatus.mockResolvedValue("paused")
  call.mockResolvedValue({ status: "paused", runCount: 0, successCount: 0, failureCount: 0 })
  mockCheck.mockImplementation(async (refs: Array<{ kind: string; id: string }>) =>
    refs.map((ref) => ({ ...ready(ref.id), item: ref }))
  )
}, 15_000)

describe("moveItems", () => {
  it("moves nothing while the host's owner has not approved a workspace", async () => {
    mockPlace.mockRejectedValueOnce(new HostConsentRequiredError("wait", "W0RK"))
    const refs = [
      { kind: "scheduled-task", id: "task-1" },
      { kind: "scheduled-task", id: "task-2" },
    ] as const
    mockCheck.mockImplementation(async () => [
      { ...ready("task-1"), item: refs[0] },
      { ...ready("task-2"), item: refs[1], ready: false },
    ])
    await expect(moveItems(HOST, refs, { adminLease: "l" }, deps())).rejects.toMatchObject({
      consentCode: "W0RK",
    })
    // Only what is about to move takes its workspace along.
    expect(mockPlace).toHaveBeenCalledWith([expect.objectContaining({ id: "task-1" })], {
      transport: expect.anything(),
      adminLease: "l",
    })
    expect(mockCreate).not.toHaveBeenCalled()
    expect(await getDb().itemMigrations.count()).toBe(0)
  })

  it("creates, confirms, fences, then arms, recording each step", async () => {
    const order: string[] = []
    mockCreate.mockImplementation(async () => order.push("create"))
    mockStatus.mockImplementation(async () => (order.push("confirm"), "paused"))
    mockSetOwner.mockImplementation(async () => order.push("fence"))
    mockArm.mockImplementation(async () => order.push("arm"))

    const outcomes = await moveItems(
      HOST,
      [{ kind: "scheduled-task", id: "task-1" }],
      { adminLease: "lease" },
      deps()
    )
    expect(outcomes).toEqual([
      {
        item: { kind: "scheduled-task", id: "task-1" },
        operationId: OP,
        ok: true,
        state: "completed",
      },
    ])
    expect(order).toEqual(["create", "confirm", "fence", "arm"])
    expect(mockCreate.mock.calls[0]?.[1]).toMatchObject({
      adminLease: "lease",
      operationId: OP,
      sourceLabel: "Work laptop",
    })
    expect(mockSetOwner).toHaveBeenCalledWith("scheduled-task", "task-1", {
      kind: "remote-host",
      hostId: HOST,
      hostLabel: "Mac mini",
      remoteItemId: "task-1",
      operationId: OP,
      movedAt: 100,
    })
    const journal = await getItemMigration(OP)
    expect(journal?.history.map((step) => step.state)).toEqual([
      "prepared",
      "created",
      "fenced",
      "completed",
    ])
    expect(journal).toMatchObject({ localStatus: "active", remoteItemId: "task-1" })
  })

  it("never fences an item the host did not keep", async () => {
    mockStatus.mockResolvedValue(null)
    const [outcome] = await moveItems(
      HOST,
      [{ kind: "scheduled-task", id: "task-1" }],
      { adminLease: "lease" },
      deps()
    )
    expect(outcome).toMatchObject({ ok: false, state: "failed" })
    expect(outcome?.error).toMatch(/item_not_on_host/)
    expect(mockSetOwner).not.toHaveBeenCalled()
    expect(await getItemMigration(OP)).toMatchObject({ state: "failed", resumeFrom: "created" })
  })

  it("leaves an item that is no longer ready untouched", async () => {
    mockCheck.mockResolvedValue([
      { ...ready(), ready: false, blockers: [{ kind: "host-too-old" }] },
    ])
    const [outcome] = await moveItems(
      HOST,
      [{ kind: "scheduled-task", id: "task-1" }],
      { adminLease: "lease" },
      deps()
    )
    expect(outcome).toMatchObject({ ok: false, state: "blocked", error: "host-too-old" })
    expect(mockCreate).not.toHaveBeenCalled()
    expect(await getItemMigration(OP)).toBeUndefined()
  })

  it("resumes a failed move from its step, under the same operation id", async () => {
    mockArm.mockRejectedValueOnce(new Error("relay dropped"))
    const [first] = await moveItems(
      HOST,
      [{ kind: "scheduled-task", id: "task-1" }],
      { adminLease: "lease" },
      deps()
    )
    expect(first).toMatchObject({ ok: false, error: "relay dropped" })
    expect(await getItemMigration(OP)).toMatchObject({ state: "failed", resumeFrom: "fenced" })

    mockCreate.mockClear()
    mockSetOwner.mockClear()
    const resumed = await resumeMove(OP, { adminLease: "lease-2" }, deps())
    expect(resumed).toMatchObject({ ok: true, state: "completed", operationId: OP })
    // Only the step that had not happened runs again.
    expect(mockCreate).not.toHaveBeenCalled()
    expect(mockSetOwner).not.toHaveBeenCalled()
    expect(mockArm).toHaveBeenCalledTimes(2)
  })

  it("picks an interrupted move back up when the same item is moved again", async () => {
    mockCreate.mockRejectedValueOnce(new Error("host restarting"))
    await moveItems(HOST, [{ kind: "scheduled-task", id: "task-1" }], { adminLease: "l" }, deps())
    await moveItems(
      HOST,
      [{ kind: "scheduled-task", id: "task-1" }],
      { adminLease: "l" },
      deps({ newOperationId: () => "should-not-be-used" })
    )
    expect(mockCreate.mock.calls.map(([, context]) => context.operationId)).toEqual([OP, OP])
    expect((await latestItemMigration("scheduled-task", "task-1"))?.state).toBe("completed")
  })
})

describe("takeBackItem", () => {
  it("does not resume a take-back while another context holds its item lock", async () => {
    owner = moved
    await withNamedLock("item-migration:scheduled-task:task-1", async () => {
      await expect(
        takeBackItem({ kind: "scheduled-task", id: "task-1" }, { adminLease: "lease" }, deps())
      ).rejects.toThrow(/migration_in_progress/)
    })
    expect(call).not.toHaveBeenCalled()
    expect(mockRemove).not.toHaveBeenCalled()
    expect(await getItemMigration(OP)).toBeUndefined()
  })

  it("continues an interrupted prepared take-back without replacing the operation", async () => {
    owner = moved
    await putItemMigration({
      operationId: "interrupted",
      direction: "take-back",
      itemKind: "scheduled-task",
      itemId: "task-1",
      itemLabel: "Morning digest",
      hostId: HOST,
      hostLabel: "Mac mini",
      remoteItemId: "task-1",
      localStatus: "active",
      state: "prepared",
      history: [{ state: "prepared", at: 1 }],
      createdAt: 1,
      updatedAt: 1,
    })
    call.mockResolvedValue(null)
    const outcome = await takeBackItem(
      { kind: "scheduled-task", id: "task-1" },
      { adminLease: "lease" },
      deps()
    )
    expect(outcome).toMatchObject({ operationId: "interrupted", state: "completed" })
    expect(mockSetOwner).toHaveBeenCalledWith(
      "scheduled-task",
      "task-1",
      undefined,
      "active",
      undefined,
      "interrupted"
    )
    expect(await getItemMigration(OP)).toBeUndefined()
  })

  it("uses a single remote task read for status and ledger even if a second would fail", async () => {
    owner = moved
    const stats = { runCount: 5, successCount: 3, failureCount: 2 }
    call
      .mockResolvedValueOnce({ status: "active", ...stats })
      .mockRejectedValue(new Error("offline"))
    const outcome = await takeBackItem(
      { kind: "scheduled-task", id: "task-1" },
      { adminLease: "lease" },
      deps()
    )
    expect(outcome.ok).toBe(true)
    expect(call).toHaveBeenCalledTimes(1)
    expect(mockSetOwner).toHaveBeenCalledWith(
      "scheduled-task",
      "task-1",
      undefined,
      "active",
      stats,
      OP
    )
  })

  it("leaves a task on the host if its budget cannot be recovered", async () => {
    owner = moved
    call.mockResolvedValue({ status: "active", successCount: 1, failureCount: 0 })
    const outcome = await takeBackItem(
      { kind: "scheduled-task", id: "task-1" },
      { adminLease: "lease" },
      deps()
    )
    expect(outcome.ok).toBe(false)
    expect(mockRemove).not.toHaveBeenCalled()
    expect(mockSetOwner).not.toHaveBeenCalled()
  })

  it("removes the host's copy, then restores this one with the host's status", async () => {
    owner = moved
    const outcome = await takeBackItem(
      { kind: "scheduled-task", id: "task-1" },
      { adminLease: "lease" },
      deps({ newOperationId: () => "take-1" })
    )
    expect(outcome).toMatchObject({ ok: true, state: "completed", operationId: "take-1" })
    expect(mockRemove).toHaveBeenCalledWith(
      "scheduled-task",
      "task-1",
      expect.objectContaining({ adminLease: "lease" })
    )
    expect(mockSetOwner).toHaveBeenCalledWith(
      "scheduled-task",
      "task-1",
      undefined,
      "paused",
      {
        runCount: 0,
        successCount: 0,
        failureCount: 0,
      },
      "take-1"
    )
  })

  it("restores without removing when the host already dropped it", async () => {
    owner = moved
    call.mockResolvedValue(null)
    await takeBackItem(
      { kind: "scheduled-task", id: "task-1" },
      { adminLease: "lease" },
      deps({ newOperationId: () => "take-1" })
    )
    expect(mockRemove).not.toHaveBeenCalled()
    expect(mockSetOwner).toHaveBeenCalledWith(
      "scheduled-task",
      "task-1",
      undefined,
      "paused",
      undefined,
      "take-1"
    )
  })

  it("only restores an unreachable host's item when asked to, and remembers to finish", async () => {
    owner = moved
    call.mockRejectedValue(new Error("no route"))
    const refused = await takeBackItem(
      { kind: "scheduled-task", id: "task-1" },
      { adminLease: "lease" },
      deps({ newOperationId: () => "take-1" })
    )
    expect(refused).toMatchObject({ ok: false, state: "failed", error: "no route" })
    expect(mockSetOwner).not.toHaveBeenCalled()

    const forced = await takeBackItem(
      { kind: "scheduled-task", id: "task-1" },
      { evenIfHostUnreachable: true },
      deps({ newOperationId: () => "take-2" })
    )
    expect(forced).toMatchObject({ ok: true, state: "awaiting-host", operationId: "take-1" })
    expect(mockSetOwner).toHaveBeenCalledWith(
      "scheduled-task",
      "task-1",
      undefined,
      "paused",
      undefined,
      "take-1"
    )

    call.mockResolvedValue({ status: "active", runCount: 3, successCount: 2, failureCount: 1 })
    const finished = await finishPendingTakeBack(
      forced.operationId,
      { adminLease: "lease" },
      deps()
    )
    expect(finished).toMatchObject({ ok: true, state: "completed" })
    expect(mockRemove).toHaveBeenCalledTimes(1)
  })

  it("refreshes the ledger on retry when the host advances during deletion", async () => {
    const { RtcCarrierError } = await import("@/lib/tauri/transport-rtc")
    owner = moved
    const initial = { runCount: 3, successCount: 2, failureCount: 1 }
    const settled = { runCount: 4, successCount: 3, failureCount: 1 }
    call
      .mockResolvedValueOnce({ status: "active", ...initial })
      .mockResolvedValueOnce({ status: "active", ...settled })
    mockRemove.mockRejectedValueOnce(new RtcCarrierError("scheduled_task_ledger_changed"))
    const restore = () =>
      takeBackItem(
        { kind: "scheduled-task", id: "task-1" },
        { adminLease: "lease", evenIfHostUnreachable: true },
        deps()
      )
    await expect(restore()).resolves.toMatchObject({ state: "failed", ok: false })
    expect(mockSetOwner).not.toHaveBeenCalled()
    expect(mockRemove.mock.calls[0][2].expectedRunStats).toEqual(initial)
    await expect(restore()).resolves.toMatchObject({ state: "completed", ok: true })
    expect(mockRemove.mock.calls[1][2].expectedRunStats).toEqual(settled)
    expect(mockSetOwner.mock.calls[0][4]).toEqual(settled)
  })

  it("keeps a pending take-back retryable when the remote ledger cannot be validated", async () => {
    owner = moved
    call.mockRejectedValueOnce(new Error("offline"))
    const pending = await takeBackItem(
      { kind: "scheduled-task", id: "task-1" },
      { evenIfHostUnreachable: true },
      deps()
    )
    expect(pending.state).toBe("awaiting-host")
    call.mockResolvedValue({ status: "active", runCount: 2, successCount: 2 })
    await expect(finishPendingTakeBack(OP, { adminLease: "lease" }, deps())).rejects.toThrow(
      /invalid_task_ledger/
    )
    expect(mockRemove).not.toHaveBeenCalled()
    expect((await getItemMigration(OP))?.state).toBe("awaiting-host")
  })

  it("replays a journaled ledger if the local write fails after remote deletion", async () => {
    owner = moved
    call.mockRejectedValueOnce(new Error("offline"))
    await takeBackItem(
      { kind: "scheduled-task", id: "task-1" },
      { evenIfHostUnreachable: true },
      deps()
    )
    const stats = { runCount: 5, successCount: 3, failureCount: 2 }
    call.mockResolvedValueOnce({ status: "active", ...stats }).mockResolvedValue(null)
    mockRemove.mockImplementationOnce(async () => {
      expect((await getItemMigration(OP))?.takeBackTasks).toEqual([
        { id: "task-1", status: "active", runStats: stats },
      ])
    })
    mockSetOwner.mockRejectedValueOnce(new Error("local write failed"))
    const finish = () => finishPendingTakeBack(OP, { adminLease: "lease" }, deps())
    await expect(finish()).rejects.toThrow("local write failed")
    expect((await getItemMigration(OP))?.state).toBe("awaiting-host")
    await expect(finish()).resolves.toMatchObject({ state: "completed" })
    expect(mockRemove).toHaveBeenCalledTimes(1)
    expect(mockSetOwner).toHaveBeenLastCalledWith(
      "scheduled-task",
      "task-1",
      undefined,
      undefined,
      stats,
      OP
    )
  })

  it("restores the status the item had before it moved, when the host cannot say", async () => {
    owner = undefined
    mockStatus.mockResolvedValue("paused")
    await moveItems(HOST, [{ kind: "scheduled-task", id: "task-1" }], { adminLease: "l" }, deps())
    owner = moved
    call.mockRejectedValue(new Error("offline"))
    await takeBackItem(
      { kind: "scheduled-task", id: "task-1" },
      { evenIfHostUnreachable: true },
      deps({ newOperationId: () => "take-1" })
    )
    expect(mockSetOwner).toHaveBeenLastCalledWith(
      "scheduled-task",
      "task-1",
      undefined,
      "active",
      undefined,
      "take-1"
    )
  })

  it("refuses an item that already runs here", async () => {
    await expect(
      takeBackItem({ kind: "scheduled-task", id: "task-1" }, { adminLease: "l" }, deps())
    ).rejects.toThrow(/item_not_moved/)
  })
})

describe("a connector's chat schedules", () => {
  const schedule = (id: string, status: string) =>
    ({
      id,
      name: id,
      type: "connection:scheduled:digest",
      status,
      payload: { adapterId: "c1" },
    }) as never

  function connectorDeps(newOperationId: string) {
    return deps({
      newOperationId: () => newOperationId,
      load: async (ref) =>
        ({
          kind: ref.kind,
          id: ref.id,
          label: "Team Telegram",
          localStatus: "enabled",
          ...(owner ? { owner } : {}),
          row: { id: ref.id },
          schedules: [schedule("d1", "active"), schedule("d2", "paused")],
        }) as unknown as LoadedItem,
    })
  }

  it("move with the connector: created after it, fenced with it, armed after it", async () => {
    mockStatus.mockResolvedValue("disabled")
    await moveItems(
      HOST,
      [{ kind: "connector-instance", id: "c1" }],
      { adminLease: "l" },
      connectorDeps(OP)
    )
    expect(companionCalls).toEqual([
      "create:d1",
      "create:d2",
      "owner:d1:remote:",
      "owner:d2:remote:",
      "arm:d1",
      "arm:d2",
    ])
    expect((await getItemMigration(OP))?.companions).toEqual([
      { kind: "scheduled-task", id: "d1", label: "d1", localStatus: "active" },
      { kind: "scheduled-task", id: "d2", label: "d2", localStatus: "paused" },
    ])
  })

  it("does not remove any companion when the next ledger read fails", async () => {
    const ref = { kind: "connector-instance" as const, id: "c1" }
    await moveItems(HOST, [ref], { adminLease: "l" }, connectorDeps(OP))
    owner = { ...moved, remoteItemId: "c1" }
    mockStatus.mockResolvedValue("enabled")
    call
      .mockResolvedValueOnce({ status: "active", runCount: 5, successCount: 5, failureCount: 0 })
      .mockRejectedValueOnce(new Error("offline"))
    const outcome = await takeBackItem(ref, { adminLease: "l" }, connectorDeps("take-1"))
    expect(outcome).toMatchObject({ ok: false, error: "offline" })
    expect(mockRemove).not.toHaveBeenCalled()
  })

  it("journals all pending companion ledgers before deletion and retries failed merges", async () => {
    const ref = { kind: "connector-instance" as const, id: "c1" }
    await moveItems(HOST, [ref], { adminLease: "l" }, connectorDeps(OP))
    owner = { ...moved, remoteItemId: "c1" }
    mockStatus.mockRejectedValueOnce(new Error("offline"))
    const pending = await takeBackItem(
      ref,
      { evenIfHostUnreachable: true },
      connectorDeps("take-1")
    )
    expect(pending.state).toBe("awaiting-host")
    const stats = { runCount: 4, successCount: 3, failureCount: 1 }
    const task = { status: "active", ...stats }
    const finish = () =>
      finishPendingTakeBack("take-1", { adminLease: "l" }, connectorDeps("take-1"))
    call.mockResolvedValueOnce(task).mockRejectedValueOnce(new Error("offline"))
    await expect(finish()).rejects.toThrow("offline")
    expect(mockRemove).not.toHaveBeenCalled()
    call.mockResolvedValueOnce(task).mockResolvedValueOnce(task).mockResolvedValue(null)
    mockSetCompanionOwner.mockRejectedValueOnce(new Error("write failed"))
    await expect(finish()).rejects.toThrow("write failed")
    expect(await getItemMigration("take-1")).toMatchObject({
      state: "awaiting-host",
      takeBackTasks: [
        { id: "d1", runStats: stats },
        { id: "d2", runStats: stats },
      ],
    })
    mockStatus.mockResolvedValue(null)
    await expect(finish()).resolves.toMatchObject({ state: "completed" })
    expect(mockRemove.mock.calls.map(([, id]) => id)).toEqual(["d1", "d2", "c1"])
    expect(mockRemove.mock.calls.map(([, , context]) => context.expectedRunStats)).toEqual([
      stats,
      stats,
      undefined,
    ])
    expect(mockSetCompanionOwner).toHaveBeenCalledWith("d1", undefined, undefined, stats, "take-1")
    expect(mockSetCompanionOwner).toHaveBeenCalledWith("d2", undefined, undefined, stats, "take-1")
  })

  it("keeps a companion ledger across a failure after remote deletion", async () => {
    const ref = { kind: "connector-instance" as const, id: "c1" }
    await moveItems(HOST, [ref], { adminLease: "l" }, connectorDeps(OP))
    owner = { ...moved, remoteItemId: "c1" }
    mockStatus.mockResolvedValue("enabled")
    const stats = { runCount: 7, successCount: 6, failureCount: 1 }
    call.mockResolvedValueOnce({ status: "paused", ...stats }).mockResolvedValue(null)
    mockRemove.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("offline"))
    const first = await takeBackItem(ref, { adminLease: "l" }, connectorDeps("take-1"))
    expect(first.ok).toBe(false)
    expect(mockRemove.mock.calls.map(([, id]) => id)).toEqual(["d1", "c1"])
    const retry = await takeBackItem(ref, { adminLease: "l" }, connectorDeps("take-2"))
    expect(retry.ok).toBe(true)
    expect(mockSetCompanionOwner).toHaveBeenCalledWith("d1", undefined, "paused", stats, "take-1")
  })

  it("come back with the connector, removed from the host first, with the host's status", async () => {
    mockStatus.mockResolvedValue("disabled")
    await moveItems(
      HOST,
      [{ kind: "connector-instance", id: "c1" }],
      { adminLease: "l" },
      connectorDeps(OP)
    )
    companionCalls.length = 0
    owner = { ...moved, remoteItemId: "c1" }
    mockStatus.mockResolvedValue("enabled")
    const stats = { runCount: 5, successCount: 4, failureCount: 1 }
    call.mockResolvedValueOnce({ status: "active", ...stats }).mockResolvedValueOnce(null)
    const order: string[] = []
    mockRemove.mockImplementation(async (_kind, id) => order.push(id))
    await takeBackItem(
      { kind: "connector-instance", id: "c1" },
      { adminLease: "l" },
      connectorDeps("take-1")
    )
    expect(call.mock.calls.map(([, payload]) => payload.taskId)).toEqual(["d1", "d2"])
    expect(order).toEqual(["d1", "c1"])
    // d1: the host's status; d2: the host had none, so its own from before the move.
    expect(companionCalls).toEqual(["owner:d1:here:active", "owner:d2:here:paused"])
    expect(mockSetCompanionOwner).toHaveBeenCalledWith("d1", undefined, "active", stats, "take-1")
  })
})

describe("requestMigrationLease", () => {
  it("asks the host for one lease covering every interactive write of a batch", async () => {
    call.mockResolvedValue({ token: "t", operations: [], expiresAt: 1 })
    await expect(requestMigrationLease(HOST, deps())).resolves.toMatchObject({ token: "t" })
    expect(call).toHaveBeenCalledWith("host_admin_lease_issue", {
      operations: [...MIGRATION_LEASE_OPERATIONS],
      ttlSeconds: MIGRATION_LEASE_TTL_SECONDS,
    })
  })
})

describe("audit P1 hardening (W01, W03, W04, W05)", () => {
  it("blocks dependent items in a batch when their connector fails mid-batch (W05)", async () => {
    mockCheck.mockResolvedValue([
      { ...ready("conn-1"), item: { kind: "connector-instance", id: "conn-1" } },
      {
        ...ready("bot-1"),
        item: { kind: "bot-installation", id: "bot-1" },
        batchDependencies: [{ kind: "connector-instance", id: "conn-1" }],
      },
    ])
    mockCreate.mockRejectedValueOnce(new Error("connector secret failed"))
    const outcomes = await moveItems(
      HOST,
      [
        { kind: "connector-instance", id: "conn-1" },
        { kind: "bot-installation", id: "bot-1" },
      ],
      { adminLease: "lease" },
      deps({
        load: async (ref) =>
          ({
            kind: ref.kind,
            id: ref.id,
            label: ref.id,
            localStatus: "enabled",
            ...(ref.kind === "connector-instance" ? { schedules: [] } : {}),
          }) as unknown as LoadedItem,
      })
    )
    expect(outcomes[0]).toMatchObject({ ok: false, state: "failed" })
    expect(outcomes[1]).toMatchObject({
      item: { kind: "bot-installation", id: "bot-1" },
      ok: false,
      state: "blocked",
    })
    expect(outcomes[1]?.error).toMatch(/depends-on/)
    expect(mockCreate).toHaveBeenCalledTimes(1)
    expect(mockSetOwner).not.toHaveBeenCalled()
  })

  it("rejects force-reclaim when a reachable host refuses permission or lease (W03)", async () => {
    const { CompanionError } = await import("@/lib/tauri/transport-companion")
    owner = moved
    mockStatus.mockResolvedValue("active")
    mockRemove.mockRejectedValueOnce(
      new CompanionError({ code: "forbidden", message: "device_revoked", retryable: false })
    )
    const denied = await takeBackItem(
      { kind: "scheduled-task", id: "task-1" },
      { adminLease: "lease", evenIfHostUnreachable: true },
      deps({ newOperationId: () => "take-denied" })
    )
    expect(denied).toMatchObject({ ok: false, state: "failed" })
    expect(mockSetOwner).not.toHaveBeenCalled()

    // Reachable host with missing adminLease must fail instead of falling into awaiting-host.
    const noLease = await takeBackItem(
      { kind: "scheduled-task", id: "task-1" },
      { evenIfHostUnreachable: true },
      deps({ newOperationId: () => "take-no-lease" })
    )
    expect(noLease).toMatchObject({ ok: false, state: "failed" })
    expect(noLease.error).toMatch(/admin_lease_required/)
    expect(mockSetOwner).not.toHaveBeenCalled()
  })

  it("carries remote scheduled-task run ledger back into setLocalOwner on take-back (W04)", async () => {
    owner = moved
    const lastRunAt = new Date("2026-12-01T10:00:00.000Z")
    call.mockResolvedValue({
      status: "active",
      runCount: 4,
      successCount: 3,
      failureCount: 1,
      lastRunAt: lastRunAt.toISOString(),
    })
    const outcome = await takeBackItem(
      { kind: "scheduled-task", id: "task-1" },
      { adminLease: "lease" },
      deps({ newOperationId: () => "take-stats" })
    )
    expect(outcome).toMatchObject({ ok: true, state: "completed" })
    expect(mockSetOwner).toHaveBeenCalledWith(
      "scheduled-task",
      "task-1",
      undefined,
      "active",
      {
        runCount: 4,
        successCount: 3,
        failureCount: 1,
        lastRunAt,
      },
      "take-stats"
    )
  })

  it("blocks concurrent in-flight moves for the same item (W01)", async () => {
    let releaseCreate!: () => void
    let markEntered!: () => void
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve
    })
    mockCreate.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseCreate = resolve
          markEntered()
        })
    )
    const first = moveItems(
      HOST,
      [{ kind: "scheduled-task", id: "task-1" }],
      { adminLease: "lease" },
      deps({ newOperationId: () => "op-first" })
    )
    await entered
    const second = await moveItems(
      HOST,
      [{ kind: "scheduled-task", id: "task-1" }],
      { adminLease: "lease" },
      deps({ newOperationId: () => "op-second" })
    )
    expect(second[0]).toMatchObject({ ok: false, state: "blocked" })
    expect(second[0]?.error).toMatch(/migration_in_progress/)
    releaseCreate()
    const firstOutcomes = await first
    expect(firstOutcomes[0]).toMatchObject({
      ok: true,
      state: "completed",
      operationId: "op-first",
    })
  })
})
