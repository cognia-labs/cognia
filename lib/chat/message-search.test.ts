import type { UIMessage } from "ai"

import { composeTurnText } from "@/lib/chat/prompt-preamble"
import {
  createMessageSearch,
  findOccurrences,
  foldCase,
  hitAt,
  locateHit,
  messageSearchText,
  stepHitIndex,
  type MessageSearchResult,
} from "./message-search"

const msg = (id: string, parts: unknown[], role = "user"): UIMessage =>
  ({ id, role, parts }) as UIMessage
const textMsg = (id: string, text: string) => msg(id, [{ type: "text", text }])

const search = (messages: UIMessage[], query: string) => createMessageSearch()(messages, query)
/** Every stop, as `message@offset`. */
const stops = (result: MessageSearchResult) =>
  Array.from({ length: result.total }, (_, position) => {
    const hit = hitAt(result, position)!
    return `${hit.id}@${hit.offset}`
  })

describe("createMessageSearch", () => {
  it("makes every occurrence a stop of its own, in conversation order", () => {
    const result = search(
      [
        textMsg("a", "deploy the worker, then deploy again"),
        textMsg("b", "unrelated"),
        textMsg("c", "DEPLOY again"),
      ],
      "deploy"
    )
    expect(stops(result)).toEqual(["a@0", "a@24", "c@0"])
    expect(hitAt(result, 1)).toEqual({
      id: "a",
      index: 0,
      offset: 24,
      ordinal: 1,
      needle: "deploy",
    })
    expect(hitAt(result, 3)).toBeNull()
  })

  it("matches case-insensitively, and without the space around the query", () => {
    expect(search([textMsg("a", "Worker")], " wOrKeR  ").total).toBe(1)
  })

  it("matches across whitespace however either side writes it", () => {
    expect(search([textMsg("a", "the\n worker")], "the  worker").total).toBe(1)
  })

  it("returns nothing for a blank query", () => {
    // Matching everything would make next/prev navigation meaningless.
    expect(search([textMsg("a", "anything")], "   ").total).toBe(0)
  })

  it("searches inside code blocks and an A2UI surface's plain-text mirror", () => {
    // A `parts[].type === "text"` walk would miss both.
    expect(
      search([msg("a", [{ type: "code", text: "const worker = 1", language: "ts" }])], "worker")
        .total
    ).toBe(1)
    expect(
      search([msg("a", [{ type: "a2ui", plainTextMirror: "Approve deployment?" }])], "deployment")
        .total
    ).toBe(1)
  })

  it("tolerates an empty conversation and a message with no parts", () => {
    expect(search([], "x").total).toBe(0)
    expect(stops(search([msg("a", []), textMsg("b", "hit")], "hit"))).toEqual(["b@0"])
  })

  it("searches the typed text, not the context envelope in front of it", () => {
    // Find-in-conversation matches what the bubble shows. A hit inside the
    // envelope would jump to a message whose visible text has no such word.
    const { text } = composeTurnText(
      "typed words",
      [{ kind: "references", text: "SECRET SNAPSHOT" }],
      { nonce: "abcdef0123" }
    )
    const message = textMsg("a", text)
    expect(messageSearchText(message)).toBe("typed words")
    expect(search([message], "secret").total).toBe(0)
  })

  it("keeps offsets in step with the text when a letter grows in lower case", () => {
    expect("İ".toLowerCase()).toHaveLength(2)
    expect(foldCase("İstanbul DEPLOY")).toBe("İstanbul deploy")
    expect(stops(search([textMsg("a", "İstanbul deploy")], "DEPLOY"))).toEqual(["a@9"])
  })

  it.each([
    ["an appended message", (rows: UIMessage[]) => [...rows, textMsg("new", "needle needle")]],
    ["older history above", (rows: UIMessage[]) => [textMsg("old", "a needle"), ...rows]],
    ["a removed message", (rows: UIMessage[]) => rows.filter((_, index) => index !== 1)],
    [
      "another branch in the middle",
      (rows: UIMessage[]) => [rows[0]!, textMsg("other", "needle"), rows[2]!],
    ],
    [
      "a reply that grew",
      (rows: UIMessage[]) => [...rows.slice(0, 2), textMsg("c", "needle, and a second needle")],
    ],
    ["the same rows", (rows: UIMessage[]) => [...rows]],
    ["an emptied conversation", () => []],
  ])("answers the same as a fresh search after %s", (_, change) => {
    const before = [textMsg("a", "needle"), textMsg("b", "x needle needle"), textMsg("c", "needle")]
    const after = change(before)
    const incremental = createMessageSearch()
    incremental(before, "needle")
    expect(incremental(after, "needle")).toEqual(search(after, "needle"))
  })

  it("keeps its answer while a reply grows without another occurrence", () => {
    const incremental = createMessageSearch()
    const rows = [textMsg("a", "needle"), textMsg("b", "writing")]
    const before = incremental(rows, "needle")
    expect(incremental([rows[0]!, textMsg("b", "writing on")], "needle")).toBe(before)
  })

  it.each([200, 2_000, 20_000])("reads one message per streamed frame among %i", (count) => {
    let reads = 0
    const counted = (id: string, text: string) =>
      Object.defineProperty({ id, role: "user" }, "parts", {
        get: () => {
          reads++
          return [{ type: "text", text }]
        },
      }) as unknown as UIMessage
    const rows = Array.from({ length: count }, (_, index) => counted(`m${index}`, "a needle"))
    const incremental = createMessageSearch()
    expect(incremental(rows, "needle").total).toBe(count)
    // Another query over the same messages extracts nothing again either.
    expect(incremental(rows, "a").total).toBeGreaterThan(0)
    incremental(rows, "needle")
    reads = 0
    const grown = [...rows.slice(0, -1), counted(`m${count - 1}`, "a needle and more")]
    incremental(grown, "needle")
    expect(reads).toBe(1)
  })
})

describe("locateHit", () => {
  const rows = [
    textMsg("a", "needle one"),
    textMsg("b", "needle two, needle three"),
    textMsg("c", "needle four"),
  ]
  const standing = hitAt(search(rows, "needle"), 2)!

  it("finds the same occurrence wherever its message is now", () => {
    expect(standing).toMatchObject({ id: "b", offset: 12 })
    const after = search([textMsg("old", "needle"), ...rows, textMsg("new", "needle")], "needle")
    expect(locateHit(after, standing)).toEqual({
      hit: { ...standing, index: 2 },
      position: 3,
    })
  })

  it("stays in the message when that occurrence went away", () => {
    const after = search([rows[0]!, textMsg("b", "needle two"), rows[2]!], "needle")
    expect(locateHit(after, standing)).toMatchObject({ hit: { id: "b", offset: 0 }, position: 1 })
  })

  it("takes the next message when its own has none left, and the last one at the end", () => {
    expect(locateHit(search([rows[0]!, rows[2]!], "needle"), standing)?.hit.id).toBe("c")
    expect(locateHit(search([rows[0]!], "needle"), standing)?.hit.id).toBe("a")
    expect(locateHit(search([], "needle"), standing)).toBeNull()
  })
})

describe("findOccurrences", () => {
  it("counts overlapping occurrences as places of their own", () => {
    expect(findOccurrences("aaa", "aa")).toEqual([0, 1])
    expect(findOccurrences("aaa", "")).toEqual([])
  })
})

describe("stepHitIndex", () => {
  it("advances forward", () => {
    expect(stepHitIndex(0, 1, 3)).toBe(1)
  })

  it("wraps past the last hit back to the first", () => {
    expect(stepHitIndex(2, 1, 3)).toBe(0)
  })

  it("wraps backwards from the first hit to the last", () => {
    expect(stepHitIndex(0, -1, 3)).toBe(2)
  })

  it("returns -1 when there are no hits", () => {
    expect(stepHitIndex(0, 1, 0)).toBe(-1)
  })

  it("resolves the only hit from an unset current index", () => {
    expect(stepHitIndex(-1, 1, 1)).toBe(0)
  })
})
