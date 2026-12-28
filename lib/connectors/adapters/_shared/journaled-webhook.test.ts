import { invoke } from "@tauri-apps/api/core"
import { listen } from "@tauri-apps/api/event"
import { journaledWebhook, takeFromJournal } from "./journaled-webhook"

jest.mock("@/lib/connectors/bus", () => ({}))

const mockInvoke = invoke as jest.Mock
const mockListen = listen as jest.Mock

type Row = { id: string; payload: string; receivedAt: number; admitted: boolean }
let journal: Row[]
let failAck = 0
const calls = (command: string) => mockInvoke.mock.calls.filter(([name]) => name === command).length

const row = (id: string, payload: unknown = { id }): Row => ({
  id,
  payload: JSON.stringify(payload),
  receivedAt: 1,
  admitted: false,
})

beforeEach(() => {
  journal = []
  failAck = 0
  mockListen.mockReset().mockResolvedValue(jest.fn())
  mockInvoke.mockReset().mockImplementation(async (command: string, args: { id?: string }) => {
    if (command === "connectors_webhook_inbound_list") return journal.map((entry) => ({ ...entry }))
    const at = journal.findIndex((entry) => entry.id === args.id)
    if (command === "connectors_webhook_inbound_claim") {
      if (at >= 0) journal[at].admitted = true
      return at >= 0
    }
    if (command === "connectors_webhook_inbound_ack") {
      if (failAck-- > 0) throw new Error("store busy")
      if (at >= 0) journal.splice(at, 1)
    }
    return undefined
  })
})
afterEach(() => jest.useRealTimers())

const isDelivery = (payload: unknown): payload is { id: string } =>
  typeof (payload as { id?: unknown })?.id === "string"

it("yields what was journaled before the start, and discards rows that are not the adapter's", async () => {
  journal = [row("foreign", { other: true }), row("kept")]
  const stop = new AbortController()
  const deliveries = journaledWebhook({
    adapterId: "a",
    signal: stop.signal,
    accepts: isDelivery,
  })
  expect((await deliveries.next()).value).toEqual({
    id: "kept",
    __cogniaIngressId: "kept",
    __cogniaIngressAdmitted: false,
  })
  expect(journal.map((entry) => entry.id)).toEqual(["kept"])
  stop.abort()
  await deliveries.return(undefined)
})

describe("takeFromJournal", () => {
  const take = (options: Partial<Parameters<typeof takeFromJournal>[0]> = {}) =>
    takeFromJournal({
      adapterId: "a",
      ingressId: "one",
      claimed: false,
      signal: new AbortController().signal,
      take: async (claim) => ((await claim.claim()) ? "accepted" : "dropped"),
      onFailure: () => undefined,
      ...options,
    })

  it("keeps the row until the delivery is taken in", async () => {
    jest.useFakeTimers()
    journal = [row("one")]
    const onFailure = jest.fn()
    const claimedBefore: boolean[] = []
    const done = take({
      onFailure,
      take: async (claim) => {
        claimedBefore.push(claim.claimed)
        await claim.claim()
        if (claimedBefore.length < 3) throw new Error("no room")
        return "accepted"
      },
    })
    await jest.advanceTimersByTimeAsync(250)
    expect(journal).toHaveLength(1)
    await jest.advanceTimersByTimeAsync(500)
    await expect(done).resolves.toBe(true)
    expect(onFailure).toHaveBeenCalledTimes(2)
    expect(claimedBefore).toEqual([false, true, true])
    expect(calls("connectors_webhook_inbound_claim")).toBe(1)
    expect(journal).toEqual([])
  })

  it("does not take a delivery in again because its row could not be released", async () => {
    jest.useFakeTimers()
    journal = [row("one")]
    failAck = 1
    const accept = jest.fn(async () => "accepted" as const)
    const done = take({ take: accept })
    await jest.advanceTimersByTimeAsync(250)
    await expect(done).resolves.toBe(true)
    expect(accept).toHaveBeenCalledTimes(1)
    expect(journal).toEqual([])
  })

  it("leaves a row it was told to drop, and one that is gone", async () => {
    journal = [row("one")]
    await expect(take({ take: async () => "dropped" })).resolves.toBe(false)
    expect(journal).toHaveLength(1)
    const accept = jest.fn(async () => "accepted" as const)
    await expect(take({ ingressId: "revoked", take: accept })).resolves.toBe(false)
    expect(accept).not.toHaveBeenCalled()
  })
})
