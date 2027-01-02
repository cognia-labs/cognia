import { estimateTokens } from "@cognia/primitives/token-estimate"

import {
  fitLiveText,
  handOverPolicy,
  HandOvers,
  splitLiveText,
  type HandOverCall,
  type HandOverDecision,
  type HandOverDeps,
  type HandOverRequest,
} from "./hand-over"
import type { LiveVoiceTurn } from "./reducer"

beforeEach(() => jest.useFakeTimers())
afterEach(() => jest.useRealTimers())

const start = (title: string): HandOverCall => ({ tool: "start_task", arguments: { title } })
const check: HandOverCall = { tool: "check_tasks", arguments: {} }

function setup(decisions: (HandOverDecision | Error)[], over: Partial<HandOverDeps> = {}) {
  const turns: LiveVoiceTurn[] = []
  const asked: HandOverRequest[] = []
  const replies: { id: string; text: string; how: string }[] = []
  const deps = {
    turns: () => turns,
    draft: () => "",
    personSpeaks: jest.fn(() => false),
    settleWords: jest.fn(),
    screen: jest.fn((text: string): string | null => text),
    decide: jest.fn(async (request: HandOverRequest) => {
      asked.push({ ...request, done: [...request.done] })
      const next = decisions.shift()
      if (!next) throw new Error("not expected")
      if (next instanceof Error) throw next
      return next
    }),
    run: jest.fn(async (_id: string, call: HandOverCall) => ({
      output: `${call.tool} done`,
      acted: call.tool !== "check_tasks",
    })),
    reply: (id: string, text: string, how: string) => replies.push({ id, text, how }),
  } satisfies HandOverDeps
  const handOvers = new HandOvers(Object.assign(deps, over))
  const person = (text: string, id = `u${turns.length}`) => {
    const at = turns.findIndex((turn) => turn.id === id)
    if (at >= 0) turns[at] = { id, role: "user", text }
    else turns.push({ id, role: "user", text })
  }
  return {
    deps,
    handOvers,
    asked,
    replies,
    person,
    voice: (text: string) => turns.push({ id: `a${turns.length}`, role: "assistant", text }),
    wait: (ms = 500) => jest.advanceTimersByTimeAsync(ms),
  }
}

describe("a hand-over", () => {
  it("is read out of the conversation, done with the tools, and answered aloud", async () => {
    const t = setup([{ calls: [start("Login bug")] }, { say: "Task one has started." }], {
      earlier: "User: hello",
    })
    t.person("fix the login bug")
    t.voice("Sure.")
    t.handOvers.begin("d1")
    await t.wait()

    expect(t.deps.run).toHaveBeenCalledWith("d1.1.1", start("Login bug"))
    expect(t.asked[0]).toEqual({
      conversation:
        "Before the call:\nUser: hello\n\nIn the call:\nUser: fix the login bug\nAssistant: Sure.",
      done: [],
    })
    expect(t.asked[1].done).toEqual([{ call: start("Login bug"), output: "start_task done" }])
    expect(t.replies).toEqual([{ id: "d1", text: "Task one has started.", how: "aloud" }])
  })

  it("waits for words that come after it, and to the end of what is being said", async () => {
    const t = setup([{ say: "Yes." }])
    t.handOvers.begin("d1")
    await t.wait(1_500)
    expect(t.deps.decide).not.toHaveBeenCalled()

    t.deps.personSpeaks.mockReturnValue(true)
    t.person("is the build", "u1")
    await t.wait(1_000)
    expect(t.deps.decide).not.toHaveBeenCalled()
    t.person("is the build green", "u1")
    t.deps.personSpeaks.mockReturnValue(false)
    await t.wait(200)

    expect(t.deps.settleWords).toHaveBeenCalledTimes(1)
    expect(t.asked[0].conversation).toContain("User: is the build green")
  })

  it("does nothing when nothing new was said", async () => {
    const t = setup([])
    t.handOvers.begin("d1")
    await t.wait(2_500)

    expect(t.deps.decide).not.toHaveBeenCalled()
    expect(t.replies).toEqual([expect.objectContaining({ id: "d1", how: "silent" })])
  })

  it("does nothing when the small model finds nothing to do", async () => {
    const t = setup([{ calls: [] }])
    t.person("thanks")
    t.handOvers.begin("d1")
    await t.wait()

    expect(t.deps.run).not.toHaveBeenCalled()
    expect(t.replies).toEqual([expect.objectContaining({ how: "silent" })])
  })

  it("asks back when it is not clear what is wanted", async () => {
    const t = setup([{ say: "Which of the two?" }])
    t.person("stop it")
    t.handOvers.begin("d1")
    await t.wait()

    expect(t.deps.run).not.toHaveBeenCalled()
    expect(t.replies).toEqual([{ id: "d1", text: "Which of the two?", how: "aloud" }])
  })

  it("starts nothing when the small model gave no usable answer, and says so", async () => {
    const t = setup([new Error("timeout")])
    t.person("fix the login bug")
    t.handOvers.begin("d1")
    await t.wait()

    expect(t.deps.run).not.toHaveBeenCalled()
    expect(t.replies[0]).toMatchObject({
      how: "aloud",
      text: expect.stringContaining("nothing was started"),
    })
  })

  it("tells what the tools answered when no words are found for it", async () => {
    const t = setup([{ calls: [start("a")] }, new Error("timeout")])
    t.person("fix a")
    t.handOvers.begin("d1")
    await t.wait()

    expect(t.replies).toEqual([{ id: "d1", text: "start_task: start_task done", how: "aloud" }])
  })

  it("acts once, but may look something up first", async () => {
    const t = setup([
      { calls: [check] },
      { calls: [start("a")] },
      { calls: [start("a")] },
      { say: "not reached" },
    ])
    t.person("start a unless it runs")
    t.handOvers.begin("d1")
    await t.wait()

    expect(t.deps.run.mock.calls.map(([id, { tool }]) => [id, tool])).toEqual([
      ["d1.1.1", "check_tasks"],
      ["d1.2.1", "start_task"],
    ])
    expect(t.replies).toHaveLength(1)
    expect(t.replies[0].text).toContain("start_task: start_task done")
  })

  it("does not look things up without an end", async () => {
    const t = setup(Array.from({ length: 9 }, () => ({ calls: [check] })))
    t.person("how is it going")
    t.handOvers.begin("d1")
    await t.wait()

    expect(t.deps.decide).toHaveBeenCalledTimes(4)
    expect(t.replies).toHaveLength(1)
  })
})

describe("privacy", () => {
  it("starts nothing when the conversation may not leave the device", async () => {
    const t = setup([], { screen: () => null })
    t.person("my card is …")
    t.handOvers.begin("d1")
    await t.wait()

    expect(t.deps.decide).not.toHaveBeenCalled()
    expect(t.replies[0]).toMatchObject({
      how: "aloud",
      text: expect.stringContaining("personal data"),
    })
  })

  it("withholds an answer that may not leave it", async () => {
    const t = setup([{ say: "SECRET" }], {
      screen: (text) => (text.includes("SECRET") ? null : text),
    })
    t.person("what is the key")
    t.handOvers.begin("d1")
    await t.wait()

    expect(t.replies[0].text).not.toContain("SECRET")
    expect(t.replies[0].how).toBe("aloud")
  })
})

describe("the next hand-over", () => {
  it("is told what the one before it did, and what was said since", async () => {
    const t = setup([
      { calls: [start("a")] },
      { say: "Started." },
      { calls: [{ tool: "tell_task", arguments: { task: 1, message: "with tests" } }] },
      { say: "Told it." },
    ])
    t.person("fix a", "u1")
    t.handOvers.begin("d1")
    await t.wait()
    t.person("fix a with tests", "u1")
    t.handOvers.begin("d2")
    await t.wait()

    expect(t.asked[2].conversation).toBe(
      [
        "In the call:",
        "User: fix a",
        '[Backend: start_task {"title":"a"} gave start_task done]',
        "User: with tests",
      ].join("\n")
    )
    expect(t.deps.run.mock.calls.map(([, { tool }]) => tool)).toEqual(["start_task", "tell_task"])
  })

  it("does nothing again for words that were acted on", async () => {
    const t = setup([{ calls: [start("a")] }, { say: "Started." }])
    t.person("fix a")
    t.handOvers.begin("d1")
    t.handOvers.begin("d2")
    await t.wait(4_000)

    expect(t.deps.run).toHaveBeenCalledTimes(1)
    expect(t.replies).toEqual([
      { id: "d1", text: "Started.", how: "aloud" },
      expect.objectContaining({ id: "d2", how: "silent" }),
    ])
  })

  it("waits for what is being started, and not for the words about it", async () => {
    let speak: (decision: HandOverDecision) => void = () => {}
    const t = setup([])
    t.deps.decide
      .mockResolvedValueOnce({ calls: [start("a")] })
      .mockReturnValueOnce(new Promise((resolve) => (speak = resolve)))
      .mockResolvedValueOnce({ say: "It runs." })
    t.person("fix a")
    t.handOvers.begin("d1")
    await t.wait()
    t.person("how is it")
    t.handOvers.begin("d2")
    await t.wait()
    expect(t.replies.map(({ id }) => id)).toEqual(["d2"])

    speak({ say: "Started." })
    await t.wait()
    expect(t.replies.map(({ id }) => id)).toEqual(["d2", "d1"])
  })

  it("goes ahead of a slow lookup, and knows that it is running", async () => {
    let found: (outcome: { output: string; acted: boolean }) => void = () => {}
    const t = setup([
      { calls: [{ tool: "web_search", arguments: { q: "x" } }] },
      { say: "Stopped." },
      { say: "Found." },
    ])
    t.deps.run.mockReturnValueOnce(new Promise((resolve) => (found = resolve)))
    t.person("look up x")
    t.handOvers.begin("d1")
    await t.wait()
    t.person("and stop task one")
    t.handOvers.begin("d2")
    await t.wait(1_000)
    expect(t.asked).toHaveLength(1)

    await t.wait(2_500)
    expect(t.asked[1].conversation).toContain('[Backend: web_search {"q":"x"} is running]')
    found({ output: "x is y", acted: false })
    await t.wait()
    expect(t.replies.map(({ text }) => text)).toEqual(["Stopped.", "Found."])
  })

  it("knows what the app dealt with itself", async () => {
    const t = setup([{ say: "Two run." }])
    t.person("stop")
    t.handOvers.dealtWithByApp()
    t.handOvers.begin("d1")
    await t.wait(2_500)
    expect(t.replies).toEqual([expect.objectContaining({ id: "d1", how: "silent" })])

    t.person("how many run")
    t.handOvers.begin("d2")
    await t.wait()
    expect(t.asked[0].conversation).toContain("User: stop\n[The app dealt with that line itself.]")
  })
})

describe("when the connection is gone", () => {
  it("answers nothing any more, and begins nothing that waited", async () => {
    let answer: (decision: HandOverDecision) => void = () => {}
    const t = setup([])
    t.deps.decide.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
    t.person("fix a")
    t.handOvers.begin("d1")
    await t.wait()
    t.handOvers.begin("d2")
    t.handOvers.reset()
    answer({ calls: [start("a")] })
    await t.wait(5_000)

    expect(t.deps.run).not.toHaveBeenCalled()
    expect(t.replies).toEqual([])
  })

  it("begins at once on the next one", async () => {
    const t = setup([{ say: "Yes." }])
    t.deps.decide.mockReturnValueOnce(new Promise(() => {}))
    t.person("one")
    t.handOvers.begin("d1")
    await t.wait()
    t.handOvers.reset()
    t.person("two")
    t.handOvers.begin("d2")
    await t.wait()

    expect(t.replies).toEqual([{ id: "d2", text: "Yes.", how: "aloud" }])
  })
})

it("reads the end of a long conversation", async () => {
  const t = setup([{ say: "Yes." }], { earlier: "x".repeat(50_000) })
  for (let i = 0; i < 60; i += 1) t.person(`${i} ${"word ".repeat(100)}`)
  t.person("the last thing")
  t.handOvers.begin("d1")
  await t.wait()

  const { conversation } = t.asked[0]
  expect(conversation.length).toBeLessThan(12_100)
  expect(conversation.endsWith("User: the last thing")).toBe(true)
  expect(conversation).not.toContain("User: 0 word")
})

describe("texts for GPT-Live", () => {
  it("are cut to what it takes at once", () => {
    expect(fitLiveText("Done.")).toBe("Done.")
    const long = "这个任务已经完成了。".repeat(200)
    expect(estimateTokens(fitLiveText(long))).toBeLessThanOrEqual(301)
    expect(fitLiveText(long).endsWith("…")).toBe(true)
  })

  it.each([
    ["words ".repeat(900)],
    ["没有空格，但有标点。".repeat(200)],
    ["x".repeat(5_000)],
    [""],
  ])("are split without losing anything", (text) => {
    const pieces = splitLiveText(text)
    expect(pieces.join("")).toBe(text)
    for (const piece of pieces) expect(estimateTokens(piece)).toBeLessThanOrEqual(300)
  })
})

it("tells the voice model what may be handed over, in short", () => {
  const policy = handOverPolicy([
    {
      type: "function",
      name: "start_task",
      description: "Start a task. Only when the user asked for it.",
      parameters: {},
    },
    { type: "function", name: "lookup", parameters: {} },
  ])

  expect(policy).toContain("- start_task: Start a task.\n- lookup: ")
  expect(policy).not.toContain("Only when the user asked")
  expect(policy).toContain("Delegate to the backend when:")
})
