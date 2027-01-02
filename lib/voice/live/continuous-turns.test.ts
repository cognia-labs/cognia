import type { Experimental_RealtimeModelV4ServerEvent as RealtimeServerEvent } from "@ai-sdk/provider"

import { ContinuousTurns } from "./continuous-turns"
import { encodeUplinkAudio } from "./pcm-codec"

const RATE = 24_000
const sound = (level: number, ms = 100) =>
  encodeUplinkAudio(new Float32Array((RATE * ms) / 1000).fill(level))

function setup() {
  const events: RealtimeServerEvent[] = []
  const speech: boolean[] = []
  const turns = new ContinuousTurns({
    sampleRate: RATE,
    emit: (event) => events.push(event),
    onSpeech: (overVoice) => speech.push(overVoice),
  })
  const say = (speaker: "user" | "assistant", delta: string, startMs: number, endMs: number) =>
    turns.readWords({ type: "transcript-fragment", speaker, delta, startMs, endMs, raw: {} })
  return {
    turns,
    events,
    speech,
    types: () => events.map(({ type }) => type),
    ofType: <T extends RealtimeServerEvent["type"]>(type: T) =>
      events.filter(
        (event): event is Extract<RealtimeServerEvent, { type: T }> => event.type === type
      ),
    voice: (ms = 100) => turns.hearVoice({ type: "audio-chunk", delta: sound(0.2, ms), raw: {} }),
    silence: (ms = 100) => turns.hearVoice({ type: "audio-chunk", delta: sound(0, ms), raw: {} }),
    person: (delta: string, startMs: number, endMs = startMs + 200) =>
      say("user", delta, startMs, endMs),
    words: (delta: string, startMs: number, endMs = startMs + 200) =>
      say("assistant", delta, startMs, endMs),
  }
}

beforeEach(() => jest.useFakeTimers())
afterEach(() => jest.useRealTimers())

describe("the replies of the voice", () => {
  it("begin with the first sound and end when it was quiet for a while", () => {
    const t = setup()
    t.silence()
    expect(t.events).toEqual([])

    t.voice()
    t.words("All ", 0)
    jest.advanceTimersByTime(500)
    t.voice()
    t.words("done.", 200)
    jest.advanceTimersByTime(1_199)
    expect(t.types()).not.toContain("response-done")
    jest.advanceTimersByTime(1)

    const { responseId } = t.ofType("response-created")[0]
    expect(t.types().slice(-3)).toEqual(["audio-transcript-done", "audio-done", "response-done"])
    expect(t.ofType("audio-transcript-done")[0]).toMatchObject({
      responseId,
      transcript: "All done.",
    })
    expect(t.ofType("response-done")[0]).toMatchObject({ responseId, status: "completed" })
  })

  it("play the pause between two sentences, and not the silence behind the last", () => {
    const t = setup()
    t.voice()
    for (let i = 0; i < 10; i += 1) t.silence()

    expect(t.ofType("audio-delta")).toHaveLength(1 + 4)
    t.voice()
    t.silence()
    expect(t.ofType("audio-delta")).toHaveLength(1 + 4 + 2)
    expect(t.ofType("response-created")).toHaveLength(1)
  })

  it("take in words that come after the sound has ended", () => {
    const t = setup()
    t.voice()
    t.words("Task two", 0, 600)
    jest.advanceTimersByTime(1_200)
    t.words(" has started.", 650, 1_100)

    expect(t.ofType("response-created")).toHaveLength(1)
    expect(t.ofType("audio-transcript-done").at(-1)).toMatchObject({
      itemId: t.ofType("audio-transcript-done")[0].itemId,
      transcript: "Task two has started.",
    })
  })

  it("begin anew with words that stand further on", () => {
    const t = setup()
    t.voice()
    t.words("One.", 0, 300)
    jest.advanceTimersByTime(1_200)
    t.words("Two.", 5_000)

    expect(t.ofType("response-created")).toHaveLength(2)
  })

  it("end sooner once the app cut them, so that the next one is heard", () => {
    const t = setup()
    t.voice()
    t.turns.cut()
    t.voice()
    jest.advanceTimersByTime(300)
    t.voice()

    expect(t.ofType("response-created").map(({ responseId }) => responseId)).toHaveLength(2)
  })

  it("are complete when the call ends, unless the voice is in the middle of one", () => {
    const t = setup()
    t.voice()
    t.words("Goodbye.", 0)
    t.turns.settleReply()
    expect(t.types()).not.toContain("response-done")

    jest.advanceTimersByTime(400)
    t.turns.settleReply()
    expect(t.types()).toContain("response-done")
  })
})

describe("what the person says", () => {
  it("is shown as it comes, and complete when no word came for a while", () => {
    const t = setup()
    t.person("fix the ", 0)
    t.person("login bug", 250)

    expect(t.turns.personSpeaks).toBe(true)
    expect(t.ofType("input-transcription-completed").at(-1)).toMatchObject({
      transcript: "fix the login bug",
      raw: { inputTranscription: { finished: false } },
    })
    jest.advanceTimersByTime(800)

    expect(t.turns.personSpeaks).toBe(false)
    expect(t.ofType("input-transcription-completed").at(-1)).toMatchObject({
      transcript: "fix the login bug",
      raw: { inputTranscription: { finished: true } },
    })
    expect(
      new Set(t.ofType("input-transcription-completed").map(({ itemId }) => itemId)).size
    ).toBe(1)
    expect(t.speech).toEqual([false])
  })

  it("goes on in the same utterance when its words only came late", () => {
    const t = setup()
    t.person("stop the", 0, 400)
    jest.advanceTimersByTime(900)
    t.person(" second one", 450, 900)
    jest.advanceTimersByTime(800)

    const complete = t
      .ofType("input-transcription-completed")
      .filter(({ raw }) => JSON.stringify(raw).includes("true"))
    expect(complete.map(({ transcript }) => transcript)).toEqual([
      "stop the",
      "stop the second one",
    ])
    expect(complete[0].itemId).toBe(complete[1].itemId)
    expect(t.speech).toHaveLength(2)
  })

  it("is two utterances when they stand apart, however they arrive", () => {
    const t = setup()
    t.person("hello", 0, 300)
    t.person("are you there", 1_500)
    jest.advanceTimersByTime(800)

    const complete = t
      .ofType("input-transcription-completed")
      .filter(({ raw }) => JSON.stringify(raw).includes("true"))
    expect(complete.map(({ transcript }) => transcript)).toEqual(["hello", "are you there"])
  })

  it("ends a reply the voice had finished, so that the answer comes behind the question", () => {
    const t = setup()
    t.voice()
    t.words("May it run?", 0, 800)
    jest.advanceTimersByTime(400)
    t.person("yes", 1_900)

    const at = t.types()
    expect(at.indexOf("response-done")).toBeGreaterThan(-1)
    expect(at.indexOf("response-done")).toBeLessThan(at.indexOf("input-transcription-completed"))
    expect(t.speech).toEqual([false])
  })

  it("leaves a reply alone that the voice is still giving", () => {
    const t = setup()
    t.voice()
    t.words("First I look at", 0, 700)
    t.person("mhm", 300)

    expect(t.types()).not.toContain("response-done")
    expect(t.speech).toEqual([true])
  })

  it.each([
    ["began before the voice", 0, 1_000, false],
    ["fell into it", 1_500, 1_000, true],
    ["may be its echo", 2_300, 1_000, true],
    ["came behind it", 2_600, 1_000, false],
  ])("is judged by the clock of the session: %s", (_, personAt, voiceAt, overVoice) => {
    const t = setup()
    t.voice()
    t.words("Yes, that may run now.", voiceAt, voiceAt + 1_000)
    jest.advanceTimersByTime(1_200)
    t.person("yes", personAt)

    expect(t.speech).toEqual([overVoice])
  })

  it("is in doubt while the voice speaks and its words have not come", () => {
    const t = setup()
    t.voice()
    t.person("yes", 5_000)

    expect(t.speech).toEqual([true])
  })

  it("can be taken as complete at once", () => {
    const t = setup()
    t.person("fix it", 0)
    t.turns.settleWords()

    expect(t.turns.personSpeaks).toBe(false)
    const said = t.ofType("input-transcription-completed").length
    jest.advanceTimersByTime(5_000)
    expect(t.ofType("input-transcription-completed")).toHaveLength(said)
  })
})

it("makes no turn of a sound the voice makes to show that it listens", () => {
  const t = setup()
  t.person("so what I want is", 0)
  t.voice()
  t.words("mm-hmm", 100)
  jest.advanceTimersByTime(700)
  t.person(" a new page", 400)
  jest.advanceTimersByTime(700)

  expect(t.ofType("audio-transcript-done")).toEqual([expect.objectContaining({ transcript: "" })])
})

it("forgets what was not complete when the connection is gone", () => {
  const t = setup()
  t.voice()
  t.person("hello", 0)
  const before = t.events.length
  t.turns.reset()
  jest.advanceTimersByTime(5_000)

  expect(t.events).toHaveLength(before)
  expect(t.turns.personSpeaks).toBe(false)
})
