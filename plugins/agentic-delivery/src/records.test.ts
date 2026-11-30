import type { PluginDeliveryDecision } from "@cognia/plugin-sdk"

import { memoryTable } from "./delivery.test-helpers"
import {
  answerOf,
  createDeliveryStore,
  DEXIE_TABLES,
  deliveryStoreOf,
  isTerminalDelivery,
  type Delivery,
  type DeliveryEvent,
} from "./records"
import manifestJson from "../plugin.json"

function delivery(over: Partial<Delivery>): Delivery {
  return {
    id: "d",
    issueId: "i",
    rootId: "r",
    cycle: 1,
    updatedAt: 1,
    status: "active",
    ...over,
  } as Delivery
}

it("declares the same tables the manifest ships", () => {
  expect(manifestJson.dexie.tables).toEqual(DEXIE_TABLES.map((table) => ({ ...table })))
})

it("lists newest first and finds deliveries by issue and by root", async () => {
  const store = createDeliveryStore({
    deliveries: memoryTable<Delivery>(),
    events: memoryTable<DeliveryEvent>(),
  })
  await store.put(delivery({ id: "a", issueId: "i1", cycle: 2, rootId: "r-a", updatedAt: 5 }))
  await store.put(delivery({ id: "b", issueId: "i1", cycle: 1, rootId: "r-b", updatedAt: 9 }))
  await store.put(delivery({ id: "c", issueId: "i2", rootId: "r-c", updatedAt: 1 }))
  expect((await store.list()).map((row) => row.id)).toEqual(["b", "a", "c"])
  expect((await store.forIssue("i1")).map((row) => row.id)).toEqual(["b", "a"])
  expect((await store.forRoot("r-c"))?.id).toBe("c")
  expect(await store.forRoot("nope")).toBeUndefined()
})

it("records a timeline fact once, keeping its first time", async () => {
  const store = createDeliveryStore({
    deliveries: memoryTable<Delivery>(),
    events: memoryTable<DeliveryEvent>(),
  })
  const event = {
    id: "d:started:1",
    deliveryId: "d",
    at: 1,
    stage: "readiness" as const,
    kind: "started",
  }
  await store.record(event)
  await store.record({ ...event, at: 99 })
  await store.record({ ...event, id: "d:ready:0", kind: "ready", at: 2 })
  expect((await store.events("d")).map((row) => [row.kind, row.at])).toEqual([
    ["started", 1],
    ["ready", 2],
  ])
})

it("needs the manifest's tables", () => {
  expect(() => deliveryStoreOf(undefined)).toThrow(/not declared/)
})

it("tells terminal deliveries apart", () => {
  expect(isTerminalDelivery({ status: "waiting" })).toBe(false)
  expect(isTerminalDelivery({ status: "rejected" })).toBe(true)
})

describe("answerOf", () => {
  const base = { id: "dd", status: "pending" } as PluginDeliveryDecision
  it("reads each settled state", () => {
    expect(answerOf(base)).toBeNull()
    expect(answerOf({ ...base, status: "approved" })?.outcome).toBe("approve")
    expect(answerOf({ ...base, status: "expired" })?.outcome).toBe("superseded")
    expect(
      answerOf({
        ...base,
        status: "denied",
        outcome: { outcome: "revise", text: " more ", at: 1, notified: true },
      })
    ).toMatchObject({ outcome: "revise", text: "more" })
    expect(
      answerOf({ ...base, status: "denied", outcome: { outcome: "reject", at: 1, notified: true } })
        ?.outcome
    ).toBe("reject")
  })
})
