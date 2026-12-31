import { readAnswer, readToolAnswer, saysSignIn } from "./read-answer"
import type { InvokeMcpToolResult } from "@/lib/mcp/invoke"

const answer = (over: Partial<InvokeMcpToolResult>): InvokeMcpToolResult => ({
  serverId: "srv",
  toolName: "t",
  isError: false,
  content: [],
  ...over,
})
const texts = (...blocks: string[]) =>
  answer({ content: blocks.map((text) => ({ type: "text", text })) })
const whole = (...rows: object[]) => ({ rows, partial: false })

describe("readAnswer", () => {
  it("reads the lists of every service, an empty one among them", () => {
    expect(readAnswer([{ id: 1 }])).toEqual(whole({ id: 1 }))
    expect(readAnswer({ ok: true, identity: "user", data: [], meta: { count: 0 } })).toEqual(
      whole()
    )
    expect(readAnswer({ ok: true, data: null })).toEqual(whole())
    expect(readAnswer({ code: 0, data: { items: null, has_more: false } })).toEqual(whole())
    expect(readAnswer({ value: [{ id: 1 }] })).toEqual(whole({ id: 1 }))
  })

  // B05: each of these used to be an empty calendar.
  it.each([
    ["an error", { error: { code: "InvalidAuthenticationToken" } }],
    ["an error beside a list", { error: "scope", items: [] }],
    ["a refused envelope", { ok: false, data: [] }],
    ["an error code", { code: 99991672, msg: "no permission", data: {} }],
    ["an error inside the envelope", { ok: true, data: { code: 1, items: [] } }],
    ["an unknown shape", { calendars: [] }],
    ["an empty object", {}],
    ["rows that are no objects", { items: ["a", "b"] }],
    ["text", "Error: not signed in"],
    ["nothing", null],
  ])("does not take %s for an empty list", (_name, payload) => {
    expect(readAnswer(payload)).toBeNull()
  })

  // B06: an empty first page with more behind it is not the whole.
  it.each([
    [{ ok: true, data: { items: [], page_token: "p2", has_more: true } }],
    [{ items: [], nextPageToken: "p2" }],
    [{ value: [], "@odata.nextLink": "https://graph.example/next" }],
    [{ events: [], totalCount: 0, partialFailures: [{ calendarId: "work" }] }],
  ])("says that there is more than %j holds", (payload) => {
    expect(readAnswer(payload)).toEqual({ rows: [], partial: true })
  })

  it("is not the whole when a row cannot be read", () => {
    expect(readAnswer({ items: [{ id: 1 }, null] })).toEqual({ rows: [{ id: 1 }], partial: true })
  })
})

describe("readToolAnswer", () => {
  it("prefers data over the text beside it, and reads the text when the data says nothing", () => {
    expect(
      readToolAnswer(answer({ ...texts("[]"), structuredContent: { items: [{ id: 1 }] } }))
    ).toEqual(whole({ id: 1 }))
    expect(
      readToolAnswer({
        ...texts('{"items":[{"id":2}]}'),
        structuredContent: { result: "see text" },
      })
    ).toEqual(whole({ id: 2 }))
  })

  it("believes a sentence that nothing was found, and no other sentence", () => {
    for (const text of [
      "No events found in 2 calendar(s).",
      "No upcoming events found.",
      "There are no unread messages",
      "0 results",
    ])
      expect(readToolAnswer(texts(text))).toEqual(whole())
    for (const text of [
      "No account found: run the auth command first",
      "No access to calendar events",
      "No events could be read: token expired",
      "Not found",
      "",
    ])
      expect(readToolAnswer(texts(text))).toBeNull()
    expect(readToolAnswer(answer({}))).toBeNull()
    expect(readToolAnswer({ ...texts("[]"), isError: true })).toBeNull()
    expect(readToolAnswer(undefined)).toBeNull()
  })

  // B06: only the first block used to be read.
  it("reads every block, and says so when one of them cannot be read", () => {
    expect(readToolAnswer(texts('[{"id":1}]', '[{"id":2}]'))).toEqual(whole({ id: 1 }, { id: 2 }))
    expect(readToolAnswer(texts('[{"id":1}]', "Error: page 2 failed"))).toEqual({
      rows: [{ id: 1 }],
      partial: true,
    })
  })
})

it("knows a sign-in that failed from a package or a file named like one", () => {
  expect(saysSignIn("HTTP 401 token expired")).toBe(true)
  expect(saysSignIn("spawn server-gmail-autoauth-mcp ENOENT")).toBe(false)
  expect(saysSignIn("EACCES: permission denied, open '/tmp/x'")).toBe(false)
})
