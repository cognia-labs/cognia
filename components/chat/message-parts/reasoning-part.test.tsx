/**
 * @jest-environment jsdom
 */

import * as ReactForMocks from "react"
import { act, fireEvent, render, screen } from "@testing-library/react"

import { Reasoning } from "@/components/ai-elements/reasoning"
import { disclosureKey } from "@/lib/chat/disclosure-memory"
import { resolveMessageDisplayOptions } from "@/lib/chat/message-display"
import { ReasoningPart, ReasoningToolRow, type ReasoningPartProps } from "./reasoning-part"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, params?: Record<string, unknown>) =>
    params ? `${key}:${JSON.stringify(params)}` : key,
}))

// Keep the body cheap: these tests assert the activity-row chrome and what the
// body is configured with, not Streamdown internals.
const mockStreamdown = jest.fn()
jest.mock("streamdown", () => ({
  parseMarkdownIntoBlocks: (markdown: string) => [markdown],
  Streamdown: (props: { children?: React.ReactNode }) => {
    mockStreamdown(props)
    return ReactForMocks.createElement(
      "div",
      { "data-testid": "reasoning-streamdown" },
      props.children
    )
  },
}))
jest.mock("@/components/chat/markdown/streaming-fence-renderers", () => ({
  withStreamingFenceRenderers: (plugins: object) => plugins,
}))
jest.mock("@/components/chat/markdown/rendering-policy", () => ({
  chatMarkdownUrlTransform: (url: string) => url,
  chatStreamdownRehypePlugins: ["shared-rehype"],
}))
const mockComponents = jest.fn((..._args: unknown[]) => ({}))
jest.mock("@/components/chat/streaming-text-part", () => ({
  StreamingBlock: "streaming-block",
  createStreamingComponents: (...args: unknown[]) => mockComponents(...args),
}))
jest.mock("@/components/ai-elements/shimmer", () => ({
  Shimmer: ({ children, className }: { children: React.ReactNode; className?: string }) =>
    ReactForMocks.createElement("span", { className, "data-testid": "shimmer" }, children),
}))
jest.mock("@/components/chat/motion/motion-reveal", () => ({
  ReadingCollapse: ({ open, children }: { open: boolean; children: React.ReactNode }) =>
    open ? ReactForMocks.createElement("div", null, children) : null,
}))
jest.mock("@/hooks/ui", () => ({
  useCopy: () => ({ copied: false, copy: jest.fn(async () => true) }),
}))

function renderRow({
  text = "weighing the options",
  isStreaming = false,
  defaultOpen,
}: {
  text?: string
  isStreaming?: boolean
  defaultOpen?: boolean
} = {}) {
  return render(
    <Reasoning isStreaming={isStreaming} defaultOpen={defaultOpen} closeOnFinish={false}>
      <ReasoningToolRow text={text} streamdownProps={{}} />
    </Reasoning>
  )
}

describe("ReasoningToolRow", () => {
  it("renders thinking as one activity-stream row led by its own label", () => {
    renderRow()
    const row = screen.getByTestId("reasoning-row")
    expect(row).toHaveAttribute("data-kind", "reasoning")
    // Done thinking → settled, same as a finished tool call.
    expect(row).toHaveAttribute("data-status", "output-available")
    expect(row).toHaveTextContent("reasoning.completed")
  })

  it("draws no THINK verb or status dot before the label", () => {
    // "Thought for N seconds" already says what the row is; a coloured THINK
    // in front of it only repeated the word.
    renderRow()
    const row = screen.getByTestId("reasoning-row")
    expect(row).not.toHaveTextContent("verb.think")
    expect(row.querySelector("span.rounded-full")).toBeNull()
    const toggle = screen.getByTestId("reasoning-row-toggle")
    expect(toggle.firstElementChild?.tagName.toLowerCase()).toBe("svg")
    expect(toggle.textContent).toBe("reasoning.completed")
  })

  it("expands and collapses like every other tool row", () => {
    renderRow({ defaultOpen: true })
    const toggle = screen.getByRole("button", { name: "reasoning.completed" })
    expect(screen.getByTestId("reasoning-streamdown")).toHaveTextContent("weighing the options")

    fireEvent.click(toggle)
    expect(screen.queryByTestId("reasoning-streamdown")).toBeNull()

    fireEvent.click(toggle)
    expect(screen.getByTestId("reasoning-streamdown")).toBeInTheDocument()
  })

  it("breaths blue and shimmers while the model is still thinking", () => {
    renderRow({ isStreaming: true })
    const row = screen.getByTestId("reasoning-row")
    expect(row).toHaveAttribute("data-status", "input-available")
    expect(screen.getByTestId("shimmer")).toHaveTextContent("reasoning.streaming")
  })

  it("offers a copy affordance for the thinking text", () => {
    renderRow()
    const toggle = screen.getByRole("button", { name: "reasoning.completed" })
    fireEvent.click(screen.getByRole("button", { name: "reasoning.copy" }))
    expect(toggle).toHaveAttribute("aria-expanded", "false")
    fireEvent.click(toggle)
    expect(screen.getByTestId("reasoning-streamdown")).toHaveTextContent("weighing the options")
  })

  it("reports the settled duration once the wrapper has timed the turn", () => {
    // Streaming stops → the wrapper records a duration and the label switches
    // to the pluralised "thought for N seconds" message. The clock is pinned:
    // with real time both renders can land in the same millisecond, which
    // rounds to a 0s duration and keeps the streaming label (a flaky failure).
    let now = 1_000_000
    const clock = jest.spyOn(Date, "now").mockImplementation(() => now)
    const { rerender } = render(
      <Reasoning isStreaming defaultOpen closeOnFinish={false}>
        <ReasoningToolRow text="t" streamdownProps={{}} />
      </Reasoning>
    )
    now += 3_000
    rerender(
      <Reasoning isStreaming={false} defaultOpen closeOnFinish={false}>
        <ReasoningToolRow text="t" streamdownProps={{}} />
      </Reasoning>
    )
    clock.mockRestore()
    expect(screen.getByTestId("reasoning-row")).toHaveTextContent(
      /reasoning\.completedSeconds|reasoning\.completed/
    )
  })
})

describe("ReasoningPart", () => {
  const display = resolveMessageDisplayOptions({ preset: "balanced" })
  const part = (props: Partial<ReasoningPartProps> = {}) => (
    <ReasoningPart
      text="weighing the options"
      isStreaming={false}
      markdown={display.markdown}
      {...props}
    />
  )
  const toggle = () => screen.getByTestId("reasoning-row-toggle")
  const body = () => mockStreamdown.mock.calls.at(-1)?.[0]

  beforeEach(() => {
    mockStreamdown.mockClear()
    mockComponents.mockClear()
  })

  it("stays closed once the reader closes it, while the thought keeps streaming", () => {
    const { rerender } = render(part({ isStreaming: true }))
    expect(toggle()).toHaveAttribute("aria-expanded", "true")

    act(() => toggle().focus())
    fireEvent.click(toggle())
    expect(toggle()).toHaveAttribute("aria-expanded", "false")

    rerender(part({ isStreaming: true, text: "weighing the options, still" }))
    expect(toggle()).toHaveAttribute("aria-expanded", "false")
    expect(toggle()).toHaveFocus()
    rerender(part({ text: "weighing the options, still. Done." }))
    expect(toggle()).toHaveAttribute("aria-expanded", "false")
  })

  it("keeps the reader's choice when the row is mounted again", () => {
    const memoryKey = disclosureKey("m-reason", "reasoning", "m-reason-0")
    const { unmount } = render(part({ isStreaming: true, memoryKey }))
    fireEvent.click(toggle())
    unmount()
    render(part({ isStreaming: true, memoryKey }))
    expect(toggle()).toHaveAttribute("aria-expanded", "false")
    // Another block still does what its default says.
    render(
      part({ isStreaming: true, memoryKey: disclosureKey("m-reason", "reasoning", "m-reason-4") })
    )
    expect(screen.getAllByTestId("reasoning-row-toggle")[1]).toHaveAttribute(
      "aria-expanded",
      "true"
    )
  })

  it("reads the same Markdown settings as the answer", () => {
    const markdown = {
      ...display.markdown,
      mathFontScale: 1.2 as const,
      mathAlign: "left" as const,
    }
    render(part({ isStreaming: true, markdown, projectRoot: "/repo", richControls: "always" }))
    expect(body()).toMatchObject({
      codeBlockMaxHeight: "var(--rich-code-max-h)",
      controls: { table: false },
      "data-rich-controls": "always",
      isAnimating: true,
      lineNumbers: markdown.codeLineNumbers,
      mode: "streaming",
    })
    expect(body().className).toContain("chat-math-lg")
    expect(body().className).toContain("chat-math-left")
    expect(body().rehypePlugins).toContain("shared-rehype")
    // Links in a thought never reach a plugin's URL handler.
    expect(mockComponents).toHaveBeenCalledWith("/repo", true, undefined, false)
  })

  it("draws no code tools when rich controls are hidden", () => {
    render(part({ defaultOpen: true, richControls: "hidden" }))
    expect(body()).toMatchObject({
      controls: false,
      "data-rich-controls": "hidden",
      isAnimating: false,
      mode: "static",
    })
  })
})
