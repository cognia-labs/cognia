import {
  DEFAULT_PET_PUSH,
  type PetPushSettings,
  type PetState,
} from "@cognia/plugin-contract/types/pet/index"

import { createPetPushEngine, type PetPushDeps, type PetPushSendOutcome } from "./engine"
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

const sentAs = (outcome: PetPushSendOutcome, replied = true) =>
  outcome === "accepted" ? { outcome, replied: Promise.resolve(replied) } : { outcome }
/** Let what follows a sent push (the pet's answer, the ledger) happen. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

function setup(over: Partial<PetPushDeps> & { state?: Partial<PetState> } = {}) {
  const { state: initial, ...rest } = over
  let conversationId: string | null = "c1"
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
  const to: string[] = []
  const deps: PetPushDeps = {
    now: () => now,
    timezone: () => Intl.DateTimeFormat().resolvedOptions().timeZone,
    settings: () => settings,
    readState: async () => state,
    updateState: async (change) => (state = change(state)),
    conversationId: () => conversationId,
    isBusy: () => busy,
    agenda: async () => ({ planned: [], ran: [], waiting: [] }),
    dueTask: async (id) => id,
    search: jest.fn(async (name: string) => [
      { title: name, url: `https://e/${name}`, content: "" },
    ]),
    pickNews: jest.fn(async (_id, _topic, pages) => pages),
    findTopic: jest.fn(async () => null),
    send: async (id, text, marker) => {
      sent.push({ text, ...marker })
      to.push(id)
      return sentAs("accepted")
    },
    ...rest,
  }
  const engine = createPetPushEngine(deps)
  return {
    engine,
    deps,
    sent,
    to,
    state: () => state,
    change: (next: Partial<PetState>) => (state = { ...state, ...next }),
    pet: (id: string | null) => (conversationId = id),
    at: (next: number) => (now = next),
    wait: (ms: number) => (now += ms),
    busy: (next: boolean) => (busy = next),
    configure: (next: Partial<PetPushSettings>) => (settings = { ...settings, ...next }),
    /** The person is there, and everything that follows from it is done. */
    async look() {
      engine.activity()
      await engine.tick()
      await settle()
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
    const send = jest.fn(async () => sentAs(outcomes[call++]!))
    const pet = setup({ send })
    await pet.look()
    await pet.look()
    await pet.look()
    await pet.look()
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

    const none = setup()
    none.pet(null)
    await none.look()
    expect(none.sent).toEqual([])

    const broken = setup({ agenda: async () => Promise.reject(new Error("db")) })
    await expect(broken.look()).resolves.toBeUndefined()
  })

  describe("what changed while something was prepared", () => {
    const noon = new Date(2026, 11, 22, 12).getTime()
    /** A watched topic whose search waits for `found()`. */
    function searching(over: Partial<PetPushDeps> = {}) {
      let found!: () => void
      const search = jest.fn(
        (name: string) =>
          new Promise<{ title: string; url: string; content: string }[]>((resolve) => {
            found = () => resolve([{ title: name, url: `https://e/${name}`, content: "" }])
          })
      )
      const pet = setup({ search, state: { watchList: [topic("a")] }, ...over })
      pet.at(noon)
      pet.engine.activity()
      return { pet, search, found: () => found() }
    }

    it.each([
      ["do not disturb", (pet: ReturnType<typeof setup>) => pet.change({ dndUntil: noon * 2 })],
      [
        "the source switched off",
        (pet: ReturnType<typeof setup>) => pet.configure({ brief: false }),
      ],
      ["the topic removed", (pet: ReturnType<typeof setup>) => pet.change({ watchList: [] })],
      ["the pet off", (pet: ReturnType<typeof setup>) => pet.pet(null)],
      ["the engine stopped", (pet: ReturnType<typeof setup>) => pet.engine.stop()],
    ])("sends nothing with %s before the search ends", async (_name, change) => {
      const { pet, search, found } = searching()
      await settle()
      expect(search).toHaveBeenCalledTimes(1)
      change(pet)
      found()
      await settle()
      expect(pet.sent).toEqual([])
    })

    it("does not give another pet what was prepared for this one, and tells it without a second search", async () => {
      const { pet, search, found } = searching()
      await settle()
      pet.pet("c2")
      found()
      await settle()
      expect(pet.sent).toEqual([])
      await pet.look()
      expect(pet.to).toEqual(["c2"])
      expect(search).toHaveBeenCalledTimes(1)
    })

    it("never offers another pet a topic from what this one may recall", async () => {
      const ledger = { day: "", briefs: 0, greeted: [], lastPushAt: null, lastOfferAt: null }
      let found!: (topic: string) => void
      const findTopic = jest.fn(() => new Promise<string>((resolve) => (found = resolve)))
      const pet = setup({ findTopic, state: { pushLedger: ledger } })
      pet.at(noon)
      pet.engine.activity()
      await settle()
      pet.pet("c2")
      found("curling")
      await settle()
      pet.engine.activity()
      void pet.engine.tick()
      await settle()
      // Asked again as the new pet, which finds its own.
      expect(findTopic).toHaveBeenCalledTimes(2)
      expect(pet.sent).toEqual([])
      found("golf")
      await settle()
      expect(pet.to).toEqual(["c2"])
      expect(pet.sent).toEqual([{ text: "offer golf", kind: "offer", topic: "golf" }])
    })

    it("gives a reminder while a search is still running", async () => {
      const { pet, found } = searching()
      await settle()
      await pet.engine.taskDue("water")
      expect(pet.sent.map((push) => push.kind)).toEqual(["reminder"])
      found()
      await settle()
      expect(pet.sent.map((push) => push.kind)).toEqual(["reminder", "brief"])
    })
  })

  it("neither searches nor asks the model again while the conversation takes nothing", async () => {
    let reachable = false
    const findTopic = jest.fn(async (): Promise<string | null> => "curling")
    const sent: string[] = []
    const send = jest.fn(async (_id: string, text: string) => {
      if (!reachable) return sentAs("unavailable")
      sent.push(text)
      return sentAs("accepted")
    })
    const ledger = { day: "", briefs: 0, greeted: [], lastPushAt: null, lastOfferAt: null }
    const pet = setup({ findTopic, send, state: { watchList: [topic("a")], pushLedger: ledger } })
    pet.at(new Date(2026, 11, 22, 12).getTime())
    for (let minute = 0; minute <= 10; minute += 1) {
      await pet.look()
      pet.wait(60_000)
    }
    expect(pet.deps.search).toHaveBeenCalledTimes(1)
    expect(findTopic).not.toHaveBeenCalled()
    expect(send).toHaveBeenCalledTimes(11)
    reachable = true
    await pet.look()
    expect(sent).toEqual(["brief a https://e/a"])
    expect(pet.deps.search).toHaveBeenCalledTimes(1)
  })

  it("counts a brief as told only once the pet has answered", async () => {
    const answers = [false, true]
    const send = jest.fn(async () => sentAs("accepted", answers.shift()))
    const pet = setup({ send, state: { watchList: [topic("a")] } })
    pet.at(new Date(2026, 11, 22, 12).getTime())
    await pet.look()
    expect(pet.state().pushLedger).toMatchObject({ briefs: 0, lastPushAt: expect.any(Number) })
    expect(pet.state().watchList[0]!.seenUrls).toEqual([])
    await pet.look()
    expect(send).toHaveBeenCalledTimes(1)
    pet.wait(PUSH_GAP_MS)
    await pet.look()
    expect(send).toHaveBeenCalledTimes(2)
    expect(pet.deps.search).toHaveBeenCalledTimes(1)
    expect(pet.state().pushLedger.briefs).toBe(1)
    expect(pet.state().watchList[0]!.seenUrls).toEqual(["https://e/a"])
  })

  it("lets a push go that the pet keeps failing to answer", async () => {
    const send = jest.fn(async () => sentAs("accepted", false))
    const pet = setup({ send })
    for (let round = 0; round < 4; round += 1) {
      await pet.look()
      pet.wait(PUSH_GAP_MS)
    }
    expect(send).toHaveBeenCalledTimes(2)
    expect(pet.state().pushLedger.greeted).toEqual(["morning"])
  })

  it("stays silent when the pages found bring nothing new, and does not weigh them twice", async () => {
    const pet = setup({ pickNews: async () => [], state: { watchList: [topic("a")] } })
    pet.at(new Date(2026, 11, 22, 12).getTime())
    await pet.look()
    expect(pet.sent).toEqual([])
    expect(pet.state().pushLedger.briefs).toBe(0)
    expect(pet.state().watchList[0]!.seenUrls).toEqual(["https://e/a"])
  })

  it("greets the person who turns up in the evening, not one last seen before it", async () => {
    const pet = setup()
    pet.at(new Date(2026, 11, 22, 16, 59).getTime())
    await pet.look()
    pet.wait(60_000)
    await pet.engine.tick()
    expect(pet.sent).toEqual([])
    pet.engine.activity()
    await settle()
    expect(pet.sent.map((push) => push.kind)).toEqual(["greeting-evening"])
  })

  it("gives the reminders behind one the conversation turns down", async () => {
    const tried: string[] = []
    const send = jest.fn(async (_id: string, text: string) => {
      tried.push(text)
      return sentAs(text === "remind bad" ? "refused" : "accepted")
    })
    const pet = setup({ send })
    pet.busy(true)
    await pet.engine.taskDue("bad")
    await pet.engine.taskDue("water")
    pet.busy(false)
    await pet.engine.tick()
    expect(tried).toEqual(["remind bad", "remind water"])
    await pet.engine.tick()
    await pet.engine.tick()
    await pet.engine.tick()
    expect(tried).toEqual(["remind bad", "remind water", "remind bad", "remind bad"])
  })

  it("reminds once of a task whose missed runs are made up for", async () => {
    const pet = setup()
    await pet.engine.taskDue("digest", { catchUp: true })
    await pet.engine.taskDue("digest", { catchUp: true })
    expect(pet.sent).toHaveLength(1)
    await pet.engine.taskDue("digest")
    expect(pet.sent).toHaveLength(2)
    const broken = setup({ dueTask: async () => Promise.reject(new Error("db")) })
    await expect(broken.engine.taskDue("water")).resolves.toBeUndefined()
  })
})
