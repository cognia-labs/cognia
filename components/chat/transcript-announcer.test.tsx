import { render, screen } from "@testing-library/react"
import "@testing-library/jest-dom"
import type { UIMessage } from "ai"

import en from "@/i18n/messages/en/chat.json"
import zh from "@/i18n/messages/zh-CN/chat.json"
import { TranscriptAnnouncer } from "./transcript-announcer"

// What is said is the whole point, so the sentences come from both languages'
// own files rather than from the English bundle the global mock reads.
let mockSentences: Record<string, string> = en.transcript.announce
jest.mock("next-intl", () => ({
  useTranslations:
    (namespace: string) =>
    (key: string, values: Record<string, string> = {}) => {
      if (namespace !== "chat.transcript.announce") throw new Error(namespace)
      return mockSentences[key]!.replace(/\{(\w+)\}/g, (_, name: string) => values[name]!)
    },
}))
beforeEach(() => void (mockSentences = en.transcript.announce))

const row = (
  id: string,
  role: UIMessage["role"],
  text: string,
  metadata?: Record<string, unknown>
): UIMessage => ({ id, role, parts: [{ type: "text", text }], metadata }) as UIMessage

const HISTORY = [row("u1", "user", "first question"), row("a1", "assistant", "first answer")]

interface Props {
  messages: UIMessage[]
  status: string
  ownAuthorId?: string | null
}

function start(props: Props) {
  const view = render(<TranscriptAnnouncer {...props} />)
  return { update: (next: Props) => view.rerender(<TranscriptAnnouncer {...next} />) }
}
const said = () => screen.getByTestId("transcript-announcer")

describe("TranscriptAnnouncer", () => {
  it("is a polite live region of its own", () => {
    start({ messages: HISTORY, status: "idle" })
    expect(said()).toHaveAttribute("aria-live", "polite")
    expect(said()).toHaveAttribute("role", "status")
  })

  it("says when a reply starts and ends, and not what it streams in between", () => {
    const { update } = start({ messages: HISTORY, status: "idle" })
    const asked = [...HISTORY, row("u2", "user", "second question")]
    update({ messages: asked, status: "streaming" })
    expect(said()).toHaveTextContent("A reply is being written.")
    for (const text of ["It", "It is", "It is done."]) {
      update({ messages: [...asked, row("a2", "assistant", text)], status: "streaming" })
      expect(said()).toHaveTextContent("A reply is being written.")
    }
    update({ messages: [...asked, row("a2", "assistant", "It is done.")], status: "idle" })
    expect(said()).toHaveTextContent("Reply finished: It is done.")
  })

  it("reads out only the start of a long reply", () => {
    const messages = [
      ...HISTORY,
      row("u2", "user", "q"),
      row("a2", "assistant", "word ".repeat(200)),
    ]
    const { update } = start({ messages, status: "streaming" })
    update({ messages, status: "idle" })
    expect(said().textContent!.length).toBeLessThan(230)
    expect(said()).toHaveTextContent(/…$/)
  })

  it("says a reply ended on a surface that has already moved it elsewhere", () => {
    const { update } = start({ messages: [row("a2", "assistant", "Moved")], status: "streaming" })
    update({ messages: [], status: "idle" })
    expect(said()).toHaveTextContent("Reply finished: Moved")
  })

  it("says when a reply fails or waits for the reader", () => {
    const { update } = start({ messages: HISTORY, status: "streaming" })
    update({ messages: HISTORY, status: "awaiting_approval" })
    expect(said()).toHaveTextContent("The reply is waiting for your approval.")
    update({ messages: HISTORY, status: "error" })
    expect(said()).toHaveTextContent("The reply failed.")
  })

  it("reads a message from someone else, and not the reader's own", () => {
    const signed = (id: string) => ({
      collaboration: { author: { id, kind: "human", displayName: id === "me" ? "Me" : "Lin" } },
    })
    const { update } = start({ messages: HISTORY, status: "idle", ownAuthorId: "me" })
    const mine = [...HISTORY, row("u2", "user", "my own words", signed("me"))]
    update({ messages: mine, status: "idle", ownAuthorId: "me" })
    expect(said()).toBeEmptyDOMElement()
    update({
      messages: [...mine, row("u3", "user", "lunch?", signed("peer"))],
      status: "idle",
      ownAuthorId: "me",
    })
    expect(said()).toHaveTextContent("New message from Lin: lunch?")
  })

  it("reads a reply that arrives whole", () => {
    const { update } = start({ messages: HISTORY, status: "idle" })
    update({ messages: [...HISTORY, row("a2", "assistant", "Scheduled report")], status: "idle" })
    expect(said()).toHaveTextContent("New reply: Scheduled report")
  })

  it("says the same words again for a second turn", () => {
    const { update } = start({ messages: HISTORY, status: "idle" })
    update({ messages: HISTORY, status: "streaming" })
    const first = said().firstElementChild
    update({ messages: HISTORY, status: "idle" })
    update({ messages: HISTORY, status: "streaming" })
    expect(said().firstElementChild).not.toBe(first)
  })

  it.each([
    ["opening a conversation", [], HISTORY],
    ["older history arriving", HISTORY.slice(1), HISTORY],
    ["a branch switch", HISTORY, [row("u1b", "user", "other"), row("a1b", "assistant", "branch")]],
    ["a deletion", HISTORY, HISTORY.slice(0, 1)],
    [
      "a notice",
      HISTORY,
      [...HISTORY, { ...row("n", "system", ""), parts: [{ type: "session-notice" }] as never }],
    ],
  ])("says nothing for %s", (_, before, after) => {
    const { update } = start({ messages: before, status: "idle" })
    update({ messages: after, status: "idle" })
    expect(said()).toBeEmptyDOMElement()
  })

  it("does not take a transcript that is still loading for news", () => {
    const { update } = start({ messages: HISTORY.slice(0, 1), status: "loading" })
    update({ messages: HISTORY, status: "idle" })
    expect(said()).toBeEmptyDOMElement()
  })

  it("speaks Chinese to a Chinese reader", () => {
    mockSentences = zh.transcript.announce
    const { update } = start({ messages: HISTORY, status: "idle" })
    update({ messages: HISTORY, status: "streaming" })
    expect(said()).toHaveTextContent("正在生成回复。")
  })
})
