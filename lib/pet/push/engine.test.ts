import {
  DEFAULT_PET_PUSH,
  type PetPushSettings,
  type PetState,
} from "@cognia/plugin-contract/types/pet/index"

import { createPetPushEngine, type PetPushDeps } from "./engine"
import { PUSH_GAP_MS } from "./gate"

jest.mock("./compose", () => ({
  composeGreeting: async (slot: string, agenda: string) => `greet ${slot} ${agenda}`,
  composeBrief: async (topic: string, items: { url: string }[]) =>
    `brief ${topic} ${items.map((item) => item.url).join(" ")}`,
  composeOffer: async (topic: string) => `offer ${topic}`,
  composeReminder: async (task: string) => (task === "secret" ? null : `remind ${task}`),
}))

const morning = new Date(2026, 11, 22, 8).getTime()
const topic = (id: string, extra: object = {}) => ({
  id,
  topic: id,
  addedAt: 0,
  lastResearchedAt: null,
  seenUrls: [] as string[],
  ...extra,
})

function setup(over: Partial<PetPushDeps> & { state?: Partial<PetState> } = {}) {
  const { state: initial, ...rest } = over
  let now = morning
  let settings: PetPushSettings = DEFAULT_PET_PUSH
  let busy = false
  let state = {
    dndUntil: null,
    pushLedger: { day: "", briefs: 0, greeted: [], lastPushAt: null, lastOfferAt: now },
    watchList: [],
    declinedTopics: [],
    ...initial,
  } as unknown as PetState
  const sent: { text: string; kind: string; topic?: string }[] = []
  const deps: PetPushDeps = {
    now: () => now,
    timezone: () => Intl.DateTimeFormat().resolvedOptions().timeZone,
    settings: () => settings,
    readState: async () => state,
    updateState: async (change) => (state = change(state)),
    conversationId: () => "c1",
    isBusy: () => busy,
    agenda: async () => [],
    dueTask: async (id) => id,
    search: jest.fn(async (name: string) => [
      { title: name, url: `https://e/${name}`, content: "" },
    ]),
    findTopic: jest.fn(async () => null),
    send: async (_id, text, marker) => {
      sent.push({ text, ...marker })
      return "accepted"
    },
    ...rest,
  }
  const engine = createPetPushEngine(deps)
  return {
    engine,
    deps,
    sent,
    state: () => state,
    at: (next: number) => (now = next),
    wait: (ms: number) => (now += ms),
    busy: (next: boolean) => (busy = next),
    configure: (next: Partial<PetPushSettings>) => (settings = { ...settings, ...next }),
    /** The person is there, and everything that follows from it is done. */
    async look() {
      engine.activity()
      await engine.tick()
    },
  }
}

describe("createPetPushEngine", () => {
  it("greets once per part of the day, and only a person who is there", async () => {
    const pet = setup()
    await pet.engine.tick()
    expect(pet.sent).toEqual([])
    await pet.look()
    await pet.look()
    pet.wait(PUSH_GAP_MS)
    await pet.look()
    expect(pet.sent).toEqual([{ text: "greet morning ", kind: "greeting-morning" }])
    pet.at(new Date(2026, 11, 22, 18).getTime())
    await pet.look()
    expect(pet.sent.map((push) => push.kind)).toEqual(["greeting-morning", "greeting-evening"])
  })

  it("briefs on new pages only, twice a day at most, a while after the greeting", async () => {
    const pet = setup({ state: { watchList: [topic("a"), topic("b"), topic("c")] } })
    await pet.look()
    await pet.look()
    expect(pet.sent.map((push) => push.kind)).toEqual(["greeting-morning"])
    for (let round = 0; round < 4; round += 1) {
      pet.wait(PUSH_GAP_MS)
      await pet.look()
    }
    expect(pet.sent.slice(1)).toEqual([
      { text: "brief a https://e/a", kind: "brief", topic: "a" },
      { text: "brief b https://e/b", kind: "brief", topic: "b" },
    ])
    expect(pet.deps.search).toHaveBeenCalledTimes(2)
    // The next day only what was not told yet.
    pet.at(new Date(2026, 11, 23, 12).getTime())
    await pet.look()
    expect(pet.sent.at(-1)).toMatchObject({ topic: "c" })
    pet.wait(PUSH_GAP_MS)
    await pet.look()
    expect(pet.sent).toHaveLength(4)
    expect(pet.state().watchList[0]!.seenUrls).toEqual(["https://e/a"])
  })

  it("searches a failing topic once a day, not every minute", async () => {
    const search = jest.fn(async () => Promise.reject(new Error("no provider")))
    const pet = setup({ search, state: { watchList: [topic("a")] } })
    pet.at(new Date(2026, 11, 22, 12).getTime())
    await pet.look()
    await pet.look()
    expect(search).toHaveBeenCalledTimes(1)
    expect(pet.sent).toEqual([])
  })

  it("never searches for something personal", async () => {
    const pet = setup({ state: { watchList: [topic("x", { topic: "ann@example.com" })] } })
    pet.at(new Date(2026, 11, 22, 12).getTime())
    await pet.look()
    expect(pet.deps.search).not.toHaveBeenCalled()
  })

  it("offers a remembered topic, and does not ask the model again soon", async () => {
    const noon = new Date(2026, 11, 22, 12).getTime()
    const findTopic = jest.fn(async (): Promise<string | null> => "curling")
    const ledger = { day: "", briefs: 0, greeted: [], lastPushAt: null, lastOfferAt: null }
    const pet = setup({ findTopic, state: { pushLedger: ledger } })
    pet.at(noon)
    await pet.look()
    expect(pet.sent).toEqual([{ text: "offer curling", kind: "offer", topic: "curling" }])
    pet.wait(PUSH_GAP_MS)
    await pet.look()
    expect(findTopic).toHaveBeenCalledTimes(1)

    const empty = setup({ findTopic: jest.fn(async () => null), state: { pushLedger: ledger } })
    empty.at(noon)
    await empty.look()
    await empty.look()
    expect(empty.deps.findTopic).toHaveBeenCalledTimes(1)
    expect(empty.sent).toEqual([])
  })

  it("reminds at night and with nobody there, but not under do not disturb", async () => {
    const pet = setup()
    pet.at(new Date(2026, 11, 22, 23, 30).getTime())
    await pet.engine.taskDue("water")
    expect(pet.sent).toEqual([{ text: "remind water", kind: "reminder" }])
    await pet.engine.taskDue("secret")
    expect(pet.sent).toHaveLength(1)

    const quiet = setup({ state: { dndUntil: morning + 1 } })
    await quiet.engine.taskDue("water")
    quiet.wait(10)
    await quiet.engine.tick()
    expect(quiet.sent).toEqual([])

    const muted = setup({ dueTask: async () => null })
    await muted.engine.taskDue("water")
    expect(muted.sent).toEqual([])
  })

  it("waits for the person's turn, and drops a reminder that waited too long", async () => {
    const pet = setup()
    pet.busy(true)
    await pet.engine.taskDue("water")
    await pet.look()
    expect(pet.sent).toEqual([])
    pet.busy(false)
    await pet.engine.tick()
    expect(pet.sent.map((push) => push.kind)).toEqual(["reminder"])

    pet.busy(true)
    await pet.engine.taskDue("late")
    pet.busy(false)
    pet.wait(2 * 60 * 60_000)
    await pet.engine.tick()
    expect(pet.sent).toHaveLength(1)
  })

  it("keeps a push the conversation did not take for the next look", async () => {
    const outcomes = ["busy", "refused", "accepted"] as const
    let call = 0
    const send = jest.fn(async () => outcomes[call++]!)
    const pet = setup({ send })
    await pet.look()
    // `activity` and `tick` each look once.
    expect(send.mock.calls.length).toBeGreaterThanOrEqual(2)
    await pet.engine.tick()
    await pet.engine.tick()
    expect(send).toHaveBeenCalledTimes(3)
    expect(pet.state().pushLedger.greeted).toEqual(["morning"])
  })

  it("says nothing with the sources off, without a pet, or when a look fails", async () => {
    const off = setup({ state: { watchList: [topic("a")] } })
    off.configure({ greeting: false, brief: false, reminder: false })
    await off.look()
    await off.engine.taskDue("water")
    expect(off.sent).toEqual([])
    expect(off.deps.search).not.toHaveBeenCalled()

    const none = setup({ conversationId: () => null })
    await none.look()
    expect(none.sent).toEqual([])

    const broken = setup({ agenda: async () => Promise.reject(new Error("db")) })
    await expect(broken.look()).resolves.toBeUndefined()
  })
})
