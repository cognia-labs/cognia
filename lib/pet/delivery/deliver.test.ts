import type { PetState } from "@cognia/plugin-contract/types/pet/index"
import type { UIMessage } from "ai"
import { readPetDelivery } from "@/lib/chat/pet-turns"

import {
  deliverToPet,
  DELIVERY_TEXT_MAX,
  withSourceRestored,
  withSourceStopped,
  type PetDeliveryDeps,
  type PetDeliveryRequest,
} from "./deliver"

const noon = new Date(2026, 11, 22, 12).getTime()
const source = { kind: "plugin", id: "news", name: "News" } as const

function setup(initial: Partial<PetState> = {}) {
  let now = noon
  let conversationId: string | null = "c1"
  let idle = true
  let broken = false
  const waiting: (() => void)[] = []
  let state = {
    dndUntil: null,
    deliveryLedger: { day: "", counts: {} },
    stoppedSources: [],
    ...initial,
  } as unknown as PetState
  const written: { id: string; message: UIMessage; preview: string }[] = []
  const deps: PetDeliveryDeps = {
    now: () => now,
    timezone: () => Intl.DateTimeFormat().resolvedOptions().timeZone,
    conversationId: () => conversationId,
    quietHours: () => ({ enabled: true, start: "23:00", end: "08:00" }),
    updateState: async (change) => (state = change(state)),
    isBusy: () => !idle,
    whenIdle: () => (idle ? Promise.resolve() : new Promise((resolve) => waiting.push(resolve))),
    write: async (id, message, preview) => {
      if (broken) throw new Error("disk")
      written.push({ id, message, preview })
    },
  }
  return {
    deps,
    written,
    state: () => state,
    at: (next: number) => (now = next),
    conversation: (id: string | null) => (conversationId = id),
    breakWrites: (next: boolean) => (broken = next),
    busy: () => (idle = false),
    /** The turn ends, and what waited for it is done. */
    rest: async () => {
      idle = true
      waiting.splice(0).forEach((run) => run())
      await new Promise((resolve) => setTimeout(resolve, 0))
    },
    send: (request: Partial<PetDeliveryRequest> = {}) =>
      deliverToPet({ source, text: "hello", ...request }, deps),
  }
}

describe("deliverToPet", () => {
  it("leaves the message as its own row, with nothing in it that reads as said", async () => {
    const pet = setup()
    await expect(
      pet.send({ text: "  line one\nline two ", title: " A  title ", link: "https://e.org/a" })
    ).resolves.toEqual({ delivered: true })
    const [{ message, preview }] = pet.written as [(typeof pet.written)[0]]
    expect(message.role).toBe("system")
    expect(message.parts).toEqual([{ type: "pet-delivery" }])
    expect(preview).toBe("A title")
    expect((message.metadata as { turnKey: string }).turnKey).toBe(`turn:${message.id}`)
    expect(readPetDelivery(message.metadata)).toEqual({
      source,
      text: "line one\nline two",
      title: "A title",
      link: "https://e.org/a",
    })
  })

  it("cuts a long text and says so, and drops a link that is not a web address", async () => {
    const pet = setup()
    await pet.send({ text: "x".repeat(DELIVERY_TEXT_MAX + 1), link: "javascript:alert(1)" })
    const delivery = readPetDelivery(pet.written[0]!.message.metadata)!
    expect(delivery.text).toHaveLength(DELIVERY_TEXT_MAX)
    expect(delivery.truncated).toBe(true)
    expect(delivery).not.toHaveProperty("link")
  })

  it("takes three a day from one source, counting each source by itself", async () => {
    const pet = setup()
    const results = await Promise.all([pet.send(), pet.send(), pet.send(), pet.send()])
    expect(results.filter((result) => result.delivered)).toHaveLength(3)
    expect(results.at(-1)).toEqual({ delivered: false, reason: "cap" })
    await expect(pet.send({ source: { ...source, id: "other" } })).resolves.toEqual({
      delivered: true,
    })
    pet.at(noon + 24 * 60 * 60_000)
    await expect(pet.send()).resolves.toEqual({ delivered: true })
  })

  it("says why it refuses, without spending the day's three", async () => {
    const pet = setup({ dndUntil: noon + 1 })
    await expect(pet.send()).resolves.toEqual({ delivered: false, reason: "dnd" })
    pet.at(new Date(2026, 11, 22, 23, 30).getTime())
    await expect(pet.send()).resolves.toEqual({ delivered: false, reason: "quiet" })
    pet.at(noon + 2)
    await expect(pet.send({ text: " \n" })).resolves.toEqual({ delivered: false, reason: "empty" })
    await expect(pet.send({ source: { kind: "agent", id: "c1", name: "Pet" } })).resolves.toEqual({
      delivered: false,
      reason: "self",
    })
    await pet.deps.updateState((state) => withSourceStopped(state, source))
    await expect(pet.send()).resolves.toEqual({ delivered: false, reason: "stopped" })
    pet.conversation(null)
    await expect(pet.send()).resolves.toEqual({ delivered: false, reason: "pet-unavailable" })
    expect(pet.written).toEqual([])
    expect(pet.state().deliveryLedger.counts).toEqual({})
  })

  it("waits for a running turn, and gives up when the conversation is gone by then", async () => {
    const pet = setup()
    pet.busy()
    await expect(pet.send()).resolves.toEqual({ delivered: true, queued: true })
    expect(pet.written).toEqual([])
    await pet.rest()
    expect(pet.written).toHaveLength(1)
    pet.busy()
    await pet.send()
    pet.conversation("c2")
    await pet.rest()
    expect(pet.written).toHaveLength(1)
    expect(pet.state().deliveryLedger.counts).toEqual({ "plugin:news": 1 })
  })

  it.each([
    ["the source was stopped", (state: PetState) => withSourceStopped(state, source)],
    ["the person asked for quiet", (state: PetState) => ({ ...state, dndUntil: noon * 2 })],
  ])("leaves nothing after the turn when meanwhile %s", async (_name, change) => {
    const pet = setup()
    pet.busy()
    await pet.send()
    await pet.deps.updateState(change)
    await pet.rest()
    expect(pet.written).toEqual([])
    expect(pet.state().deliveryLedger.counts).toEqual({ "plugin:news": 0 })
  })

  it("waits again when the next turn begins while it is being weighed", async () => {
    const pet = setup()
    const { updateState } = pet.deps
    pet.busy()
    await pet.send()
    pet.deps.updateState = async (change) => {
      pet.busy()
      pet.deps.updateState = updateState
      return updateState(change)
    }
    await pet.rest()
    expect(pet.written).toEqual([])
    await pet.rest()
    expect(pet.written).toHaveLength(1)
  })

  it("says that a message was not saved, and does not count it", async () => {
    const pet = setup()
    pet.breakWrites(true)
    for (let round = 0; round < 3; round += 1) {
      await expect(pet.send()).resolves.toEqual({ delivered: false, reason: "failed" })
    }
    pet.breakWrites(false)
    await expect(pet.send()).resolves.toEqual({ delivered: true })
    expect(pet.state().deliveryLedger.counts).toEqual({ "plugin:news": 1 })
  })
})

describe("stopping a source", () => {
  it("lists it once and lets it back", () => {
    const state = setup().state()
    const stopped = withSourceStopped(state, source)
    expect(stopped.stoppedSources).toEqual([{ key: "plugin:news", name: "News" }])
    expect(withSourceStopped(stopped, source)).toBe(stopped)
    expect(withSourceRestored(stopped, "plugin:news").stoppedSources).toEqual([])
    expect(withSourceRestored(state, "plugin:news")).toBe(state)
  })
})
