import type { UIMessage } from "ai"

import { refusedHostPlaceholderRows } from "./refused-host-message"
import { createTranscriptTracker } from "./transcript-shape"

const row = (
  id: string,
  role: UIMessage["role"],
  text: string,
  metadata?: Record<string, unknown>
): UIMessage => ({ id, role, parts: [{ type: "text", text }], ...(metadata ? { metadata } : {}) })

const transcript = (count: number): UIMessage[] =>
  Array.from({ length: count }, (_, index) =>
    row(`m${index}`, index % 2 === 0 ? "user" : "assistant", `row ${index}`, { createdAt: index })
  )

/** One streamed frame: the tail is a new object with more text. */
const grown = (rows: UIMessage[], text = "more"): UIMessage[] => [
  ...rows.slice(0, -1),
  { ...rows.at(-1)!, parts: [{ type: "text", text }] },
]

describe("createTranscriptTracker", () => {
  it("keeps ids and structure while only the reply's text grows", () => {
    const track = createTranscriptTracker()
    const first = track(transcript(4))
    const next = grown(first.messages)
    const second = track(next)
    expect(second.messages).toBe(next)
    expect(second.ids).toBe(first.ids)
    expect(second.structure).toBe(first.structure)
  })

  it("ignores the metadata a reply rewrites while it streams", () => {
    const track = createTranscriptTracker()
    const first = track(transcript(4))
    const tail = first.messages[3]!
    const second = track([
      ...first.messages.slice(0, 3),
      { ...tail, metadata: { createdAt: 3, stepUsage: { output_tokens: 9 } } },
    ])
    expect(second.structure).toBe(first.structure)
  })

  it.each([
    [
      "an equal-length branch switch",
      (rows: UIMessage[]) => rows.with(1, row("b", "assistant", "x")),
    ],
    ["rows inserted above", (rows: UIMessage[]) => [row("older", "user", "x"), ...rows]],
    ["a row appended", (rows: UIMessage[]) => [...rows, row("new", "user", "x")]],
    ["a row removed", (rows: UIMessage[]) => rows.toSpliced(1, 1)],
    ["two rows swapped", (rows: UIMessage[]) => [rows[1]!, rows[0]!, ...rows.slice(2)]],
  ])("gives new ids in the new order for %s", (_name, change) => {
    const track = createTranscriptTracker()
    const first = track(transcript(4))
    const next = change(first.messages)
    const second = track(next)
    expect(second.ids).not.toBe(first.ids)
    expect(second.ids).toEqual(next.map((message) => message.id))
    expect(second.structure).toEqual(next)
  })

  it.each([
    ["a question's text", 0, { parts: [{ type: "text", text: "edited" }] }],
    ["a question's label", 0, { metadata: { createdAt: 0, minimapLabel: "Plan" } }],
    ["a reply's agent", 1, { metadata: { createdAt: 1, run: { agent: { presetId: "plan" } } } }],
    ["a reply's timestamp", 1, { metadata: { createdAt: 99 } }],
  ])("refreshes the structure but not the ids when %s changes", (_name, index, patch) => {
    const track = createTranscriptTracker()
    const first = track(transcript(4))
    const next = first.messages.with(index, { ...first.messages[index]!, ...patch } as UIMessage)
    const second = track(next)
    expect(second.ids).toBe(first.ids)
    expect(second.structure).not.toBe(first.structure)
    expect(second.structure[index]).toBe(next[index])
  })

  it("leaves hidden rows out, and looks again only when the structure changes", () => {
    const hiddenRows = jest.fn(refusedHostPlaceholderRows)
    const track = createTranscriptTracker(hiddenRows)
    const hostState = { actionId: "a1" }
    const rows = [row("m1", "user", "queued", { hostState }), row("reply", "assistant", "answer")]
    expect(track(rows).ids).toEqual(["m1", "reply"])
    expect(track(grown(rows)).ids).toEqual(["m1", "reply"])
    expect(hiddenRows).toHaveBeenCalledTimes(1)

    // The Host refuses the message: the failed copy replaces the placeholder.
    const refusal = { code: "denied", at: 1, messageId: "m1" }
    const refused = [
      ...rows,
      row("copy", "user", "queued", { hostState: { ...hostState, optimistic: true, refusal } }),
    ]
    const shape = track(refused)
    expect(shape.ids).toEqual(["reply", "copy"])
    expect(shape.messages.map((message) => message.id)).toEqual(["reply", "copy"])
    // Still dropped, and still the same ids, as the rows around it stream.
    const later = refused.with(1, { ...refused[1]!, parts: [{ type: "text", text: "longer" }] })
    expect(track(later).ids).toBe(shape.ids)
    expect(track(later).messages[0]).toBe(later[1])
  })

  it.each([200, 2_000, 20_000])(
    "reads only the growing row per streamed frame at %d rows",
    (count) => {
      const read = new Set<string>()
      const watched = transcript(count).map(
        (message) =>
          new Proxy(message, {
            get: (target, key) => {
              read.add(target.id)
              return Reflect.get(target, key)
            },
          })
      )
      const track = createTranscriptTracker(refusedHostPlaceholderRows)
      track(watched)
      read.clear()
      let frame = watched
      for (let step = 0; step < 5; step++) {
        const tail = frame.at(-1)!
        frame = [
          ...frame.slice(0, -1),
          new Proxy(
            { ...tail },
            {
              get: (target, key) => {
                read.add(target.id)
                return Reflect.get(target, key)
              },
            }
          ),
        ]
        track(frame)
      }
      expect([...read]).toEqual([`m${count - 1}`])
    }
  )
})
