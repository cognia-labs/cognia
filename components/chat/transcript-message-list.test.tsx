import { fireEvent, render, screen } from "@testing-library/react"
import { DEFAULT_MESSAGE_DISPLAY_OPTIONS } from "@/lib/chat/message-display"
import { READ_ONLY_MESSAGE_COMMANDS } from "@/lib/chat/message-action-commands"
import type { UIMessage } from "ai"

import { TranscriptMessageList } from "./transcript-message-list"

const renderedMessageIds: string[] = []
const renderedMessageDisplays: unknown[] = []
const renderedCommands: unknown[] = []

jest.mock("./message-renderer", () => ({
  MessageRenderer: ({
    message,
    isStreaming,
    isLastAssistant,
    messageDisplay,
  }: {
    message: UIMessage
    isStreaming?: boolean
    isLastAssistant?: boolean
    messageDisplay?: unknown
  }) => {
    renderedMessageIds.push(message.id)
    renderedCommands.push(
      (
        jest.requireActual("./message-render-context") as typeof import("./message-render-context")
      ).useMessageRenderContext().allowedCommands
    )
    // The list supplies display settings through the context (D10).
    renderedMessageDisplays.push(
      messageDisplay ??
        (
          jest.requireActual(
            "./message-render-context"
          ) as typeof import("./message-render-context")
        ).useMessageRenderContext().messageDisplay
    )
    return (
      <div
        tabIndex={0}
        data-testid={`canonical-message-${message.id}`}
        data-streaming={isStreaming ? "true" : "false"}
        data-last-assistant={isLastAssistant ? "true" : "false"}
      >
        {message.parts.map((part) =>
          part.type === "text" ? (part as { text: string }).text : part.type
        )}
      </div>
    )
  },
}))

let visibleIndexes: number[] | null = null
let virtualizerOptions: {
  count: number
  overscan?: number
  getItemKey: (index: number) => string
} | null = null
const virtualizer = {
  getVirtualItems: () => {
    const indexes =
      visibleIndexes ?? Array.from({ length: virtualizerOptions!.count }, (_, index) => index)
    return indexes
      .filter((index) => index < virtualizerOptions!.count)
      .map((index) => ({
        index,
        key: virtualizerOptions!.getItemKey(index),
        start: index * 200,
        size: 200,
      }))
  },
  getTotalSize: () => virtualizerOptions!.count * 200,
  measureElement: jest.fn(),
  measure: jest.fn(),
}

jest.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: (options: NonNullable<typeof virtualizerOptions>) => {
    virtualizerOptions = options
    return virtualizer
  },
}))

function message(id: string, role: UIMessage["role"], text: string): UIMessage {
  return { id, role, parts: [{ type: "text", text }] }
}

describe("<TranscriptMessageList />", () => {
  it("retains a styled, focusable native scroll surface without a timeline", () => {
    render(<TranscriptMessageList sessionId="s" messages={[]} status="idle" />)
    const log = screen.getByRole("log")
    expect(log).toHaveClass("conversation-scroll")
    expect(log).toHaveAttribute("tabindex", "0")
    expect(log).toHaveAccessibleName()
    expect(screen.queryByRole("scrollbar")).not.toBeInTheDocument()
  })

  it.each(["streaming", "awaiting_approval"] as const)(
    "keeps a growing tail in document flow during %s",
    (status) => {
      visibleIndexes = [48]
      const messages = Array.from({ length: 50 }, (_, i) =>
        message(`m${i}`, i % 2 ? "assistant" : "user", `body ${i}`)
      )
      const { rerender } = render(
        <TranscriptMessageList sessionId="s" messages={messages} status={status} />
      )
      expect(virtualizerOptions?.count).toBe(49)
      const tail = screen.getByTestId("canonical-message-m49").parentElement!
      const focused = screen.getByTestId("canonical-message-m49")
      focused.focus()
      expect(tail).toHaveAttribute("data-index", "-1")
      expect(tail.style.position).toBe("")
      expect(screen.getByTestId("canonical-message-m49")).toHaveAttribute("data-streaming", "true")
      visibleIndexes = [48, 49]
      rerender(<TranscriptMessageList sessionId="s" messages={messages} status="idle" />)
      expect(virtualizerOptions?.count).toBe(50)
      expect(screen.getByTestId("canonical-message-m49").parentElement).toHaveAttribute(
        "data-index",
        "49"
      )
      expect(screen.getAllByTestId("canonical-message-m49")).toHaveLength(1)
      expect(screen.getByTestId("canonical-message-m49")).toBe(focused)
      expect(document.activeElement).toBe(focused)
      // Resuming retains the node but queued measurements must ignore it.
      rerender(<TranscriptMessageList sessionId="s" messages={messages} status={status} />)
      expect(screen.getByTestId("canonical-message-m49")).toBe(focused)
      expect(tail).toHaveAttribute("data-index", "-1")
    }
  )

  it("pins restored history and finalization while respecting a reader who scrolls up", () => {
    const messages = Array.from({ length: 50 }, (_, index) =>
      message(`m${index}`, "assistant", "body")
    )
    const { rerender } = render(
      <TranscriptMessageList sessionId="s" messages={[]} status="loading" />
    )
    const scroll = screen.getByRole("log")
    let height = 10000
    Object.defineProperties(scroll, {
      scrollHeight: { get: () => height, configurable: true },
      clientHeight: { get: () => 500, configurable: true },
    })
    rerender(<TranscriptMessageList sessionId="s" messages={messages} status="idle" />)
    expect(scroll.scrollTop).toBe(10000)
    scroll.scrollTop = 2000
    fireEvent.scroll(scroll)
    height = 11000
    rerender(<TranscriptMessageList sessionId="s" messages={[...messages]} status="streaming" />)
    expect(scroll.scrollTop).toBe(2000)
    rerender(<TranscriptMessageList sessionId="s" messages={[...messages]} status="idle" />)
    expect(scroll.scrollTop).toBe(2000)
    scroll.scrollTop = height - 500
    fireEvent.scroll(scroll)
    rerender(<TranscriptMessageList sessionId="s" messages={[...messages]} status="streaming" />)
    height = 12000
    rerender(<TranscriptMessageList sessionId="s" messages={[...messages]} status="idle" />)
    expect(scroll.scrollTop).toBe(12000)
    scroll.scrollTop = 1000
    fireEvent.scroll(scroll)
    rerender(<TranscriptMessageList sessionId="other" messages={messages} status="idle" />)
    expect(scroll.scrollTop).toBe(12000)
  })

  it("keeps disclosure nodes mounted when the transcript crosses the virtualization threshold", () => {
    const messages = Array.from({ length: 40 }, (_, index) =>
      message(`m${index}`, "assistant", "body")
    )
    const { rerender } = render(
      <TranscriptMessageList sessionId="s" messages={messages} status="idle" />
    )
    const first = screen.getByTestId("canonical-message-m0")
    rerender(
      <TranscriptMessageList
        sessionId="s"
        messages={[...messages, message("new", "user", "next")]}
        status="idle"
      />
    )
    expect(screen.getByTestId("canonical-message-m0")).toBe(first)
    rerender(<TranscriptMessageList sessionId="s" messages={messages} status="idle" />)
    expect(screen.getByTestId("canonical-message-m0")).toBe(first)
  })

  it("keys height measurements by session and message across history clipping", () => {
    const messages = Array.from({ length: 50 }, (_, i) =>
      message(`m${i}`, "assistant", `body ${i}`)
    )
    const { rerender } = render(
      <TranscriptMessageList sessionId="s" messages={messages} status="idle" />
    )
    const key = virtualizerOptions!.getItemKey(1)
    rerender(<TranscriptMessageList sessionId="s" messages={messages.slice(1)} status="idle" />)
    expect(virtualizerOptions!.getItemKey(0)).toBe(key)
    rerender(<TranscriptMessageList sessionId="other" messages={messages.slice(1)} status="idle" />)
    expect(virtualizerOptions!.getItemKey(0)).not.toBe(key)
  })
  beforeEach(() => {
    renderedMessageIds.length = 0
    renderedMessageDisplays.length = 0
    visibleIndexes = null
    virtualizerOptions = null
  })

  it("offers its rows no command that writes the conversation or needs it open", () => {
    render(
      <TranscriptMessageList
        sessionId="s1"
        status="idle"
        messages={[message("m1", "user", "hi")]}
      />
    )
    expect(renderedCommands.at(-1)).toBe(READ_ONLY_MESSAGE_COMMANDS)
    for (const id of ["truncate", "branch", "restorePoint", "bookmark", "quote", "reply"] as const)
      expect(READ_ONLY_MESSAGE_COMMANDS.has(id)).toBe(false)
  })

  it("renders rich remote messages through the canonical renderer", () => {
    render(
      <TranscriptMessageList
        sessionId="remote-1"
        messages={[
          message("u1", "user", "question"),
          {
            id: "a1",
            role: "assistant",
            parts: [
              { type: "text", text: "**answer**" },
              { type: "tool-shell", toolCallId: "tool-1", state: "input-available", input: {} },
            ],
          } as UIMessage,
        ]}
        status="streaming"
        // Spread from the shipped defaults: the hand-written literal went stale
        // when `ResolvedMessageDisplayOptions` gained `markdown` and `bodyFont`
        // (ADR-0127), and would go stale again on the next field.
        messageDisplay={{
          ...DEFAULT_MESSAGE_DISPLAY_OPTIONS,
          preset: "inspector",
          layout: "hybrid",
          actions: "all",
          agentFlowMode: "detailed",
          reasoning: "expanded",
          tools: "expanded",
          sources: "expanded",
          richControls: "always",
          motion: "restrained",
        }}
      />
    )

    expect(screen.getByRole("log")).toHaveAttribute("data-session-id", "remote-1")
    expect(screen.getByTestId("canonical-message-a1")).toHaveAttribute("data-streaming", "true")
    expect(screen.getByTestId("canonical-message-a1")).toHaveAttribute(
      "data-last-assistant",
      "true"
    )
    expect(renderedMessageIds).toEqual(["u1", "a1"])
    expect(renderedMessageDisplays).toEqual([
      expect.objectContaining({ preset: "inspector" }),
      expect.objectContaining({ preset: "inspector" }),
    ])
  })

  it("mounts only the virtualizer window for a large transcript", () => {
    visibleIndexes = [48, 49]
    const messages = Array.from({ length: 50 }, (_, index) =>
      message(`m${index}`, index % 2 === 0 ? "user" : "assistant", `message ${index}`)
    )

    render(<TranscriptMessageList sessionId="remote-large" messages={messages} status="idle" />)

    expect(virtualizerOptions).toMatchObject({ count: 50, overscan: 5 })
    expect(renderedMessageIds).toEqual(["m48", "m49"])
    expect(screen.queryByTestId("canonical-message-m0")).not.toBeInTheDocument()
  })

  it("keeps drawing the reply live while a follow-up typed during it waits below", () => {
    visibleIndexes = null
    const followUp = {
      ...message("s1", "user", "one more thing"),
      metadata: { steer: { entryId: "s1", state: "accepted" } },
    }
    const messages = [
      ...Array.from({ length: 48 }, (_, i) => message(`m${i}`, "user", "q")),
      message("reply", "assistant", "Writing"),
      followUp,
    ]
    const { container } = render(
      <TranscriptMessageList sessionId="s" messages={messages} status="streaming" />
    )
    expect(screen.getByTestId("canonical-message-reply")).toHaveAttribute("data-streaming", "true")
    expect(container.querySelector("[data-msg-streaming]")).toHaveAttribute("data-msg-id", "reply")
    // It cannot leave the measured rows: the follow-up has to stay below it.
    expect(virtualizerOptions!.count).toBe(50)
  })

  it("keys rows by what is drawn now, and asks again only when their order changes", () => {
    visibleIndexes = [0]
    const history = Array.from({ length: 50 }, (_, i) => message(`m${i}`, "user", "q"))
    const list = (next: UIMessage[]) => (
      <TranscriptMessageList sessionId="s" messages={next} status="streaming" />
    )
    const { rerender } = render(list([...history, message("live", "assistant", "Wri")]))
    const first = virtualizerOptions!.getItemKey
    rerender(list([...history, message("live", "assistant", "Writing")]))
    expect(virtualizerOptions!.getItemKey).toBe(first)
    rerender(
      list([...history.with(49, message("other", "user", "?")), message("o", "assistant", "")])
    )
    expect(virtualizerOptions!.getItemKey(49)).toBe("s:other")
    expect(virtualizerOptions!.getItemKey(50)).toBe("s:o")
  })

  it.each([200, 2_000, 20_000])(
    "reads no row off screen among %i for a streamed frame",
    (count) => {
      visibleIndexes = [count - 1]
      const read = new Set<string>()
      const history = Array.from(
        { length: count },
        (_, i) =>
          new Proxy(message(`m${i}`, i % 2 ? "assistant" : "user", "text"), {
            get(target, key, receiver) {
              read.add(target.id)
              return Reflect.get(target, key, receiver)
            },
          })
      )
      const list = (reply: string) => (
        <TranscriptMessageList
          sessionId="s"
          messages={[...history, message("live", "assistant", reply)]}
          status="streaming"
        />
      )
      const { rerender } = render(list("Wri"))
      read.clear()
      rerender(list("Writing"))
      expect([...read]).toEqual([`m${count - 1}`])
    }
  )

  it("keeps rows out of the live region and says what happened beside it", () => {
    visibleIndexes = null
    const messages = [message("u1", "user", "q"), message("a1", "assistant", "Done")]
    const { rerender } = render(
      <TranscriptMessageList sessionId="s" messages={messages} status="streaming" />
    )
    const log = screen.getByRole("log")
    const announcer = screen.getByTestId("transcript-announcer")
    expect(log).toHaveAttribute("aria-live", "off")
    expect(log).not.toContainElement(announcer)
    rerender(<TranscriptMessageList sessionId="s" messages={messages} status="idle" />)
    expect(announcer).not.toBeEmptyDOMElement()
  })
})
