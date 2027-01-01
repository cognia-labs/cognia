import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { act, render, screen, waitFor } from "@testing-library/react"
import { createElement, memo, useContext, type ComponentType, type ReactNode } from "react"

const mockStreamdownParser = jest.fn((markdown: string) =>
  markdown.split(/(\n\n+)/).filter((block) => block.length > 0)
)
jest.mock(
  "streamdown",
  () => ({
    Block: ({ content }: { content: string }) => (
      <div data-testid="streamdown-block">{content}</div>
    ),
    parseMarkdownIntoBlocks: (markdown: string) => mockStreamdownParser(markdown),
  }),
  { virtual: true }
)

// Stub MessageResponse so we can inspect what gets passed in.
const mockMessageResponse = jest.fn()
// Set to draw blocks through the `BlockComponent` the part hands in, from the
// props it was handed with.
let mockRenderBlocks: ((props: Record<string, unknown>) => Array<Record<string, unknown>>) | null =
  null
jest.mock("@/components/ai-elements/message", () => ({
  MessageResponse: (props: {
    children: ReactNode
    BlockComponent?: (props: Record<string, unknown>) => ReactNode
  }) => {
    mockMessageResponse(props)
    const Block = props.BlockComponent
    return (
      <div data-testid="msg-response">
        {props.children}
        {Block &&
          mockRenderBlocks?.(props as never).map((block, index) => (
            <Block key={index} {...block} />
          ))}
      </div>
    )
  },
}))

// Control reduced-motion so we can assert the caret's blink toggles.
const flowMotion = { reduce: false, durationScale: 1 }
jest.mock("@/components/chat/motion/motion-reveal", () => ({
  useFlowMotion: () => flowMotion,
}))

const mockMarkdownRenderer = jest.fn()
// Set to mount this inside every finished tree.
let mockInsideRenderer: ComponentType | null = null
jest.mock("./markdown-renderer", () => ({
  MarkdownRenderer: (props: { content: string }) => {
    mockMarkdownRenderer(props)
    const Inside = mockInsideRenderer
    return (
      <div data-testid="finalized-markdown-content">
        {props.content}
        {Inside && <Inside />}
      </div>
    )
  },
}))
jest.mock("./markdown/rendering-policy", () => ({
  chatMarkdownUrlTransform: (url: string) => url,
  chatStreamdownRehypePlugins: ["shared-rehype"],
}))

import {
  FinalizedLongTextPart,
  layoutLongText,
  STREAMING_INK_ANIMATION,
  StreamingTextPart,
  blockRendersCode,
  createStreamingComponents,
} from "./streaming-text-part"
import { MessageAnchorRevealContext } from "@/components/chat/markdown/message-anchor-navigation"
import { remarkChatMath, shieldMath } from "@/components/chat/markdown/latex-math"
import {
  rehypeMessageAnchors,
  type MessageAnchorOptions,
} from "@/components/chat/markdown/message-anchors"
import {
  selectStreamdownPlugins,
  streamdownPlugins,
} from "@/components/chat/markdown/streamdown-plugins"
import type { MessageMarkdownOptions } from "@cognia/plugin-contract/types/appearance/index"
import { chatCodeThemeInputs } from "@/lib/shiki/chat-code-themes"
import { clearAllLinkMatchers, registerLinkMatcher } from "@/lib/plugin/api/link-matchers"

const MARKDOWN_DEFAULTS: MessageMarkdownOptions = {
  math: true,
  mermaid: true,
  diff: true,
  codeLineNumbers: true,
  codeWrap: false,
  mathFontScale: 1,
  mathAlign: "center",
  mathCopy: true,
  charts: true,
  blockDensity: "compact",
  blockBorder: true,
  blockHeader: true,
  codeMaxHeight: "tall",
  codeTheme: "one",
}

describe("StreamingTextPart", () => {
  it("refreshes link metadata when only the message identity changes", async () => {
    const { rerender } = render(<StreamingTextPart text="same" messageId="first" isStreaming />)
    const first = mockMessageResponse.mock.calls.at(-1)?.[0].components
    rerender(<StreamingTextPart text="same" messageId="second" isStreaming />)
    const second = mockMessageResponse.mock.calls.at(-1)?.[0].components
    expect(second).not.toBe(first)
    registerLinkMatcher("identity-test", {
      id: "reference",
      patterns: ["example.com/**"],
      component: ({ href, messageId, children }) => (
        <a href={href} data-message-id={messageId}>
          {children}
        </a>
      ),
    })
    const Anchor = second.a as React.ComponentType<{ href: string; children: ReactNode }>
    render(<Anchor href="https://example.com/pr/1">Review</Anchor>)
    // The plugin surface loads when a matcher first claims a link; the plain
    // link stands in until then.
    await waitFor(() =>
      expect(screen.getByRole("link", { name: "Review" })).toHaveAttribute(
        "data-message-id",
        "second"
      )
    )
  })

  it("keeps reasoning links on the host renderer when plugins are opted out", () => {
    const component = jest.fn(() => <span>plugin</span>)
    registerLinkMatcher("reasoning-test", {
      id: "reference",
      patterns: ["example.com/**"],
      component,
    })
    const Anchor = createStreamingComponents(undefined, true, undefined, false)
      .a as React.ComponentType<{ href: string; children: ReactNode }>
    render(<Anchor href="https://example.com/pr/1">Review</Anchor>)
    expect(screen.getByRole("link", { name: "Review" })).toHaveAttribute("target", "_blank")
    expect(component).not.toHaveBeenCalled()
  })

  afterEach(() => act(() => clearAllLinkMatchers()))

  it("renders streaming inline code with the finalised branch's span", () => {
    const InlineCode = createStreamingComponents("/repo").inlineCode as React.ComponentType<{
      children: ReactNode
    }>
    const { container } = render(
      <p>
        <InlineCode>npm run dev</InlineCode> then <InlineCode>src/app.ts:9</InlineCode>
      </p>
    )
    const plain = screen.getByText("npm run dev")
    expect(plain).toHaveAttribute("data-markdown-inline-code")
    // Streamdown's default pinned `text-sm`; the shared span lets typeset size
    // it at 0.85em, the same as the finalised branch.
    expect(plain.className).not.toMatch(/\btext-(xs|sm|base)\b/)
    expect(container.querySelectorAll("[data-markdown-inline-code]")).toHaveLength(2)
    expect(screen.getByRole("button", { name: "src/app.ts:9" })).toBeInTheDocument()
  })

  it("updates the streaming anchor after registration and forwards message metadata", () => {
    render(
      <StreamingTextPart
        text="[Review](https://example.com/pr/1)"
        messageId="stream-message"
        isStreaming
      />
    )
    const Anchor = mockMessageResponse.mock.calls.at(-1)?.[0].components.a as React.ComponentType<{
      href: string
      children: ReactNode
    }>
    render(
      <p>
        <Anchor href="https://example.com/pr/1">Review</Anchor>
      </p>
    )
    act(() => {
      registerLinkMatcher("stream-test", {
        id: "reference",
        patterns: ["example.com/**"],
        component: ({ href, children, messageId, isStreaming }) => (
          <a href={href} data-message-id={messageId} data-streaming={String(isStreaming)}>
            {children}
          </a>
        ),
      })
    })
    expect(screen.getByRole("link", { name: "Review" })).toHaveAttribute(
      "data-message-id",
      "stream-message"
    )
    expect(screen.getByRole("link", { name: "Review" })).toHaveAttribute("data-streaming", "true")
    expect(screen.getByRole("link", { name: "Review" }).parentElement?.tagName).toBe("SPAN")
  })

  beforeEach(() => {
    flowMotion.reduce = false
    flowMotion.durationScale = 1
    mockMessageResponse.mockClear()
    mockStreamdownParser.mockClear()
  })
  it("renders the supplied text via MessageResponse", () => {
    const { getByTestId } = render(<StreamingTextPart text="hello world" isStreaming={true} />)
    expect(getByTestId("msg-response").textContent).toBe("hello world")
  })

  it("updates when the streaming text grows", () => {
    const { getByTestId, rerender } = render(<StreamingTextPart text="hello" isStreaming={true} />)
    expect(getByTestId("msg-response").textContent).toBe("hello")
    rerender(<StreamingTextPart text="hello world" isStreaming={true} />)
    expect(getByTestId("msg-response").textContent).toBe("hello world")
  })

  it("renders when isStreaming flips to false", () => {
    const { getByTestId, rerender } = render(
      <StreamingTextPart text="finalised" isStreaming={true} />
    )
    rerender(<StreamingTextPart text="finalised" isStreaming={false} />)
    expect(getByTestId("msg-response").textContent).toBe("finalised")
    expect(mockMessageResponse.mock.calls.at(-1)?.[0]).toMatchObject({
      controls: { table: false },
      isAnimating: false,
      mode: "streaming",
      rehypePlugins: ["shared-rehype", [rehypeMessageAnchors, { scope: expect.any(String) }]],
    })
  })

  it("forwards active streaming state to Streamdown animation and table controls", () => {
    render(<StreamingTextPart text="hello" isStreaming={true} />)

    expect(mockMessageResponse.mock.calls.at(-1)?.[0]).toMatchObject({
      controls: { table: false },
      isAnimating: true,
      mode: "streaming",
      rehypePlugins: ["shared-rehype", [rehypeMessageAnchors, { scope: expect.any(String) }]],
    })
  })

  it("memo equality skips identical re-renders (text + isStreaming unchanged)", () => {
    const { getByTestId, rerender } = render(<StreamingTextPart text="same" isStreaming={true} />)
    const beforeNode = getByTestId("msg-response")
    rerender(<StreamingTextPart text="same" isStreaming={true} />)
    // Memo skip is internal; we verify the DOM is stable across the rerender.
    const afterNode = getByTestId("msg-response")
    expect(afterNode).toBe(beforeNode)
    expect(afterNode.textContent).toBe("same")
  })

  it("renders an empty string as no visible text", () => {
    const { getByTestId } = render(<StreamingTextPart text="" isStreaming={true} />)
    expect(getByTestId("msg-response").textContent).toBe("")
  })

  it("uses Streamdown's own caret rather than a sibling element", () => {
    // ADR-0138 — the hand-rolled caret was a sibling of <MessageResponse> inside
    // MessageContent's flex column, so it held a 16px row plus an 8px gap under
    // the reply for the whole turn and vanished in one 24px step at the seal.
    // Streamdown renders it as an ::after on the last block: inline, no box.
    const { container } = render(<StreamingTextPart text="hello" isStreaming={true} />)
    const props = mockMessageResponse.mock.calls.at(-1)?.[0] as {
      caret?: string
      className?: string
    }
    expect(props.caret).toBe("block")
    expect(props.className).toContain("[&>*:last-child]:after:animate-pulse")
    // Nothing else is rendered beside the response.
    expect(container.firstElementChild?.childElementCount ?? 0).toBe(0)
  })

  it("keeps the caret but drops its blink under reduced motion", () => {
    flowMotion.reduce = true
    render(<StreamingTextPart text="hello" isStreaming={true} />)
    const props = mockMessageResponse.mock.calls.at(-1)?.[0] as {
      caret?: string
      className?: string
    }
    expect(props.caret).toBe("block")
    expect(props.className).not.toContain("animate-pulse")
  })

  it("streams text in with the per-character ink reveal", () => {
    render(<StreamingTextPart text="hello" isStreaming={true} />)
    const props = mockMessageResponse.mock.calls.at(-1)?.[0] as { animated?: unknown }
    expect(props.animated).toBe(STREAMING_INK_ANIMATION)
    expect(STREAMING_INK_ANIMATION).toEqual({
      animation: "ink",
      duration: 90,
      easing: "cubic-bezier(.215,.61,.355,1)",
      sep: "char",
      stagger: 30,
    })
  })

  it("drops the ink reveal under reduced motion", () => {
    flowMotion.reduce = true
    render(<StreamingTextPart text="hello" isStreaming={true} />)
    const props = mockMessageResponse.mock.calls.at(-1)?.[0] as { animated?: unknown }
    expect(props.animated).toBe(false)
  })

  it("backs the ink reveal with a globals.css keyframe Streamdown's span names", () => {
    // Streamdown stamps `--sd-animation: sd-<animation>` on each span and does
    // not ship its stylesheet here, so the keyframe and the span rule are ours.
    const css = readFileSync(path.join(process.cwd(), "app/globals.css"), "utf8")
    expect(css).toContain(`@keyframes sd-${STREAMING_INK_ANIMATION.animation} {`)
    expect(css).toMatch(/\[data-sd-animate\] \{\s*animation: var\(--sd-animation/)
    expect(css).toContain("filter: blur(6px)")
  })

  it("supplies incremental parsing and a typeset-aware block wrapper to Streamdown", () => {
    render(<StreamingTextPart text="hello" isStreaming={true} />)
    const props = mockMessageResponse.mock.calls.at(-1)?.[0] as {
      parseMarkdownIntoBlocksFn?: (markdown: string) => string[]
      BlockComponent?: React.ComponentType<{ content: string }>
    }
    expect(props.parseMarkdownIntoBlocksFn).toEqual(expect.any(Function))
    expect(props.BlockComponent).toBeDefined()

    const initial = `${"stable\n\n".repeat(1_000)}active`
    props.parseMarkdownIntoBlocksFn!(initial)
    mockStreamdownParser.mockClear()
    props.parseMarkdownIntoBlocksFn!(`${initial} tail`)
    expect(mockStreamdownParser.mock.calls[0]?.[0].length).toBeLessThan(100)

    // ADR-0138 — no `content-visibility` on the streaming path: every block of
    // the reply being streamed is on screen, so skipping render buys nothing,
    // while the row IS measured, so blocks flipping rendered/skipped feed a
    // height-change loop straight back into the virtualizer.
    const plain = render(createElement(props.BlockComponent!, { content: "just prose" }))
    const plainWrapper = plain.getByTestId("streamdown-block").parentElement!
    expect(plainWrapper.className).not.toContain("content-visibility")
    expect(plainWrapper.className).not.toContain("contain-intrinsic-size")
    plain.unmount()

    // A block that renders a <pre> still gets typeset's opt-out marker — that
    // is the one thing this wrapper is for.
    const fenced = render(createElement(props.BlockComponent!, { content: "```ts\nx\n```" }))
    expect(fenced.getByTestId("streamdown-block").parentElement).toHaveClass("not-typeset")
  })

  it("uses native-safe external links while streaming", () => {
    render(<StreamingTextPart text="[site](https://example.com)" isStreaming={true} />)
    const props = mockMessageResponse.mock.calls.at(-1)?.[0] as {
      components?: {
        a?: React.ComponentType<{ href?: string; children?: ReactNode }>
      }
    }
    const Anchor = props.components?.a
    expect(Anchor).toBeDefined()

    render(createElement(Anchor!, { href: "https://example.com" }, "site"))
    expect(screen.getByRole("link", { name: "site" })).toHaveAttribute("target", "_blank")
  })

  it("turns workspace links into project file actions while streaming", () => {
    render(
      <StreamingTextPart text="[app](src/app.ts#L7C2)" isStreaming={true} projectRoot="/repo" />
    )
    const props = mockMessageResponse.mock.calls.at(-1)?.[0] as {
      components?: {
        a?: React.ComponentType<{ href?: string; children?: ReactNode }>
      }
    }
    const Anchor = props.components?.a
    expect(Anchor).toBeDefined()

    render(createElement(Anchor!, { href: "src/app.ts#L7C2" }, "app"))
    expect(screen.getByRole("button", { name: "app" })).toBeInTheDocument()
  })

  // Headings used to be styled on the finalised branch only, so every heading
  // rendered at body size for the whole stream and jumped when the turn ended.
  // Both branches now take them from `createSharedMarkdownComponents`.
  it("supplies headings mid-stream so they do not resize when the turn finalises", () => {
    render(<StreamingTextPart text="# Title" isStreaming={true} />)
    const props = mockMessageResponse.mock.calls.at(-1)?.[0] as {
      components?: Record<string, React.ComponentType<{ children?: ReactNode }>>
    }
    const H1 = props.components?.h1
    expect(H1).toBeDefined()

    render(createElement(H1!, {}, "Title"))
    expect(screen.getByRole("heading", { level: 1, name: "Title" })).toHaveClass("scroll-mt-20")
  })

  it("renders an href-less anchor without attempting a workspace lookup", () => {
    render(<StreamingTextPart text="hello" isStreaming={true} projectRoot="/repo" />)
    const props = mockMessageResponse.mock.calls.at(-1)?.[0] as {
      components?: {
        a?: React.ComponentType<{ href?: string; children?: ReactNode }>
      }
    }
    // Half-streamed markdown produces `[label](` with no URL yet.
    render(createElement(props.components!.a!, {}, "dangling"))
    const link = screen.getByText("dangling")
    expect(link.tagName).toBe("A")
    expect(link).toHaveAttribute("href", "")
  })

  it("puts the chat typeset preset on the streaming container", () => {
    render(<StreamingTextPart text="hello" isStreaming={true} />)
    const props = mockMessageResponse.mock.calls.at(-1)?.[0] as { className?: string }
    // The finalised branch carries the same pair on `MarkdownRenderer`; if the
    // two ever diverge the whole turn re-flows when streaming ends.
    expect(props.className).toContain("typeset")
    expect(props.className).toContain("typeset-chat")
  })

  // `code`/`pre` stay with `@streamdown/code` on this path, so there is no
  // component override to mark — the block wrapper is the only seam we own.
  it("opts fenced-code blocks out of typeset but leaves prose blocks in", () => {
    render(<StreamingTextPart text="hello" isStreaming={true} />)
    const props = mockMessageResponse.mock.calls.at(-1)?.[0] as {
      BlockComponent?: React.ComponentType<{ content: string }>
    }
    const Block = props.BlockComponent!

    const fence = render(createElement(Block, { content: "```js\nconst a = 1\n```" }))
    expect(fence.container.querySelector(".not-typeset")).toBeTruthy()

    const prose = render(createElement(Block, { content: "just a paragraph" }))
    expect(prose.container.querySelector(".not-typeset")).toBeNull()
  })
})

describe("StreamingTextPart and the shared configuration (D7)", () => {
  afterEach(() => {
    mockRenderBlocks = null
  })

  it("hands Streamdown the text as written, with the syntax and completion that read its math", () => {
    const text = "area \\[x^2\\] and `\\(y\\)`, open \\[ a_1"
    render(<StreamingTextPart text={text} isStreaming />)
    const props = mockMessageResponse.mock.calls.at(-1)?.[0] as {
      children: string
      plugins: { math?: { remarkPlugin: unknown } }
      parseMarkdownIntoBlocksFn: (text: string) => string[]
      remend: { handlers: Array<{ handle: (text: string) => string }> }
    }
    expect(props.children).toBe(text)
    expect(props.plugins.math?.remarkPlugin).toBe(remarkChatMath)
    // What the completion pass hides, the block parser shows again.
    const shielded = props.remend.handlers[0].handle(text)
    expect(shielded).toBe(shieldMath(text, true))
    expect(shielded).not.toBe(text)
    expect(props.parseMarkdownIntoBlocksFn(shielded).join("")).toBe(text)
  })

  it("leaves LaTeX alone when math is off", () => {
    render(
      <StreamingTextPart
        text={"$x$ \\[x\\]"}
        isStreaming
        markdown={{ ...MARKDOWN_DEFAULTS, math: false }}
      />
    )
    const props = mockMessageResponse.mock.calls.at(-1)?.[0] as {
      children: string
      plugins: object
      remend: { handlers: Array<{ handle: (text: string) => string }> }
    }
    expect(props.children).toBe("$x$ \\[x\\]")
    expect(props.plugins).not.toHaveProperty("math")
    // Escaped brackets are still hidden from the link completion; `$` is text.
    expect(props.remend.handlers[0].handle("$x$ \\[x\\]")).toBe(shieldMath("$x$ \\[x\\]", false))
  })

  describe("anchors", () => {
    type Blocks = { Block: unknown }
    const streamdown = jest.requireMock("streamdown") as Blocks
    const original = streamdown.Block
    let drawn: Map<number, { content: string; rehypePlugins: unknown[]; renders: number }>

    /** Draws the blocks Streamdown would: what its block parser returns, through the part's own block. */
    function streamInto(view: ReturnType<typeof render> | null, text: string) {
      const element = (
        <StreamingTextPart text={text} messageId="m1" anchorScope="m1-0" isStreaming />
      )
      const plugins = ["shared-rehype", [rehypeMessageAnchors, { scope: "m1-0" }]]
      mockRenderBlocks = (props) =>
        (props.parseMarkdownIntoBlocksFn as (text: string) => string[])(text).map(
          (content, index) => ({
            index,
            content,
            rehypePlugins: (listsByBlock[index] ??= plugins),
            chatDocument: props.chatDocument,
          })
        )
      if (view) view.rerender(element)
      else view = render(element)
      return view
    }
    let listsByBlock: unknown[][]
    const namesOf = (index: number) =>
      (drawn.get(index)!.rehypePlugins.at(-1) as [unknown, MessageAnchorOptions])[1].names

    beforeEach(() => {
      drawn = new Map()
      listsByBlock = []
      streamdown.Block = memo(function RecordingBlock(props: {
        index: number
        content: string
        rehypePlugins: unknown[]
      }) {
        const renders = (drawn.get(props.index)?.renders ?? 0) + 1
        drawn.set(props.index, { ...props, renders })
        return null
      })
    })
    afterEach(() => {
      streamdown.Block = original
      mockRenderBlocks = null
    })

    it("hands each block the names its anchors have in the whole reply", () => {
      streamInto(null, "## Setup\n\nprose\n\n## Setup\n\n## Setup-1")
      const headings = [...drawn.values()].filter(({ content }) => content.startsWith("#"))
      expect(headings).toHaveLength(3)
      // The names ride as JSON options on the one named step: Streamdown caches
      // a processor per plugin name and options, so a closure would be shared.
      expect(headings.map(({ rehypePlugins }) => rehypePlugins)).toEqual(
        [
          ["setup", "setup"],
          ["setup", "setup-1"],
          ["setup-1", "setup-1-1"],
        ].map((name) => ["shared-rehype", [rehypeMessageAnchors, { scope: "m1-0", names: [name] }]])
      )
      // A block without anchors keeps the shared list, and its processor.
      const prose = [...drawn.values()].find(({ content }) => content === "prose")!
      expect(prose.rehypePlugins).toBe(listsByBlock[2])
    })

    it("draws a settled block once while the blocks after it grow", () => {
      const view = streamInto(null, "## Setup\n\nSee [it][doc].\n\n## Se")
      for (const tail of ["tup", "tup\n\nmore", "tup\n\nmore text\n\n## Setup"]) {
        streamInto(view, `## Setup\n\nSee [it][doc].\n\n## Se${tail}`)
      }
      expect(drawn.get(0)!.renders).toBe(1)
      expect(drawn.get(2)!.renders).toBe(1)
    })

    it("draws only the blocks a late link definition changes", () => {
      const before = "## Setup\n\nSee [it][doc].\n\nplain\n\n"
      const view = streamInto(null, before)
      const settled = drawn.get(0)!.renders
      streamInto(view, `${before}[doc]: https://example.com/doc`)
      expect(drawn.get(0)!.renders).toBe(settled)
      expect(drawn.get(2)!.content).toBe("[doc]: https://example.com/doc\n\nSee [it][doc].")
      expect(drawn.get(2)!.renders).toBe(2)
    })

    it("names a heading anew when a late definition changes its text and the ones after it", () => {
      const before = "## [Setup][a]\n\n## Setup\n\n"
      const view = streamInto(null, before)
      expect(namesOf(0)).toEqual([["setupa", "setupa"]])
      expect(namesOf(2)).toEqual([["setup", "setup"]])
      // The second heading's own source does not change, only its name.
      streamInto(view, `${before}[a]: https://example.com`)
      expect(namesOf(0)).toEqual([["setup", "setup"]])
      expect(namesOf(2)).toEqual([["setup", "setup-1"]])
    })
  })

  it("hands onOpenProjectFile to links and code spans", () => {
    const onOpenProjectFile = jest.fn()
    const components = createStreamingComponents("/repo", false, "m1", true, onOpenProjectFile)
    const InlineCode = components.inlineCode as (props: { children: ReactNode }) => ReactNode
    const element = InlineCode({ children: "src/a.ts" }) as { props: Record<string, unknown> }
    expect(element.props.onOpenProjectFile).toBe(onOpenProjectFile)
    const Link = components.a as (props: { href: string; children: ReactNode }) => ReactNode
    const link = Link({ href: "src/a.ts", children: "a" }) as { props: Record<string, unknown> }
    expect(link.props.onOpenProjectFile).toBe(onOpenProjectFile)
  })
})

describe("layoutLongText", () => {
  it("splits a long reply into sections of blocks", () => {
    const text = Array.from({ length: 20 }, (_, index) => `paragraph ${index}`).join("\n\n")
    const sections = layoutLongText(text)!
    expect(sections.length).toBeGreaterThan(1)
    expect(sections.join("")).toBe(text)
  })

  it("keeps a reply with link or footnote definitions whole", () => {
    expect(layoutLongText("see [doc][ref]\n\nmore\n\n[ref]: https://example.com")).toBeNull()
    expect(layoutLongText("a claim[^1]\n\nmore\n\n[^1]: the source")).toBeNull()
  })

  it("does not read definitions inside a code fence", () => {
    expect(layoutLongText("```\n[^1]: not a footnote\n[x]: not a link\n```\n\ntext")).not.toBeNull()
  })
})

describe("FinalizedLongTextPart", () => {
  it("names every section's anchors in one pass, under the message's scope", () => {
    const text = Array.from({ length: 20 }, (_, index) => `## Setup ${index % 2}`).join("\n\n")
    mockMarkdownRenderer.mockClear()
    render(<FinalizedLongTextPart text={text} messageId="m1" anchorScope="m1-0" />)

    const sections = mockMarkdownRenderer.mock.calls.map(
      ([props]) => props as { anchorScope: string; anchorNames: Array<[string, string]> }
    )
    expect(sections).toHaveLength(3)
    expect(new Set(sections.map(({ anchorScope }) => anchorScope))).toEqual(new Set(["m1-0"]))
    const names = sections.flatMap(({ anchorNames }) => anchorNames.map(([, name]) => name))
    expect(names).toHaveLength(new Set(names).size)
    expect(names.slice(0, 4)).toEqual(["setup-0", "setup-1", "setup-0-1", "setup-1-1"])
  })

  it("mounts a deferred section when a link goes to an anchor inside it", () => {
    const text = [
      "start",
      ...Array.from({ length: 80 }, (_, index) => `paragraph ${index}`),
      "## Far",
    ].join("\n\n")
    const OriginalObserver = global.IntersectionObserver
    global.IntersectionObserver = class {
      observe() {}
      disconnect() {}
    } as unknown as typeof IntersectionObserver
    let reveal: ((name: string) => boolean) | null = null
    mockInsideRenderer = function Probe() {
      reveal = useContext(MessageAnchorRevealContext)
      return null
    }
    try {
      render(<FinalizedLongTextPart text={text} messageId="m1" />)
      const mounted = () =>
        screen.getAllByTestId("finalized-markdown-section").map((section) => section.textContent)
      expect(mounted().join("")).not.toContain("## Far")
      let found: boolean[] = []
      act(() => {
        found = [reveal!("nowhere"), reveal!("far")]
      })
      expect(found).toEqual([false, true])
      expect(mounted()).toHaveLength(4)
      expect(mounted().join("")).toContain("## Far")
    } finally {
      mockInsideRenderer = null
      global.IntersectionObserver = OriginalObserver
    }
  })

  it("renders a reply with footnotes as one tree", () => {
    mockMarkdownRenderer.mockClear()
    const text = `${"x\n\n".repeat(30)}claim[^1]\n\n[^1]: source`
    render(<FinalizedLongTextPart text={text} />)
    expect(mockMarkdownRenderer).toHaveBeenCalledTimes(1)
    expect(mockMarkdownRenderer.mock.calls[0][0]).toMatchObject({ content: text })
    expect(mockMarkdownRenderer.mock.calls[0][0]).not.toHaveProperty("anchorNames")
  })

  it("mounts initial sections and defers distant Markdown until it approaches the viewport", () => {
    const callbacks: IntersectionObserverCallback[] = []
    const OriginalObserver = global.IntersectionObserver
    class FakeIntersectionObserver {
      constructor(callback: IntersectionObserverCallback) {
        callbacks.push(callback)
      }
      observe = jest.fn()
      disconnect = jest.fn()
      unobserve = jest.fn()
      takeRecords = jest.fn(() => [])
      root = null
      rootMargin = "1200px 0px"
      thresholds = [0]
    }
    global.IntersectionObserver = FakeIntersectionObserver as unknown as typeof IntersectionObserver
    const text = Array.from({ length: 80 }, (_, index) => `paragraph ${index}`).join("\n\n")

    try {
      render(<FinalizedLongTextPart text={text} messageId="m1" />)

      expect(screen.getAllByTestId("finalized-markdown-section")).toHaveLength(3)
      const placeholders = screen.getAllByTestId("finalized-markdown-placeholder")
      expect(placeholders.length).toBeGreaterThan(0)
      // Each reserves the height its own source estimates, not one fixed guess (D14).
      const reserved = placeholders.map((element) => element.style.containIntrinsicSize)
      for (const size of reserved) expect(size).toMatch(/^auto \d+px$/)
      expect(reserved[0]).not.toBe("auto 320px")

      act(() => {
        callbacks[0]?.(
          [{ isIntersecting: true } as IntersectionObserverEntry],
          {} as IntersectionObserver
        )
      })

      expect(screen.getAllByTestId("finalized-markdown-section")).toHaveLength(4)
    } finally {
      global.IntersectionObserver = OriginalObserver
    }
  })
})

describe("markdown knobs (ADR-0127)", () => {
  beforeEach(() => {
    mockMessageResponse.mockClear()
    mockMarkdownRenderer.mockClear()
  })

  it("selectStreamdownPlugins returns stable, toggle-honouring plugin sets", () => {
    expect(selectStreamdownPlugins()).toBe(streamdownPlugins)
    expect(selectStreamdownPlugins({ math: true, mermaid: true })).toBe(streamdownPlugins)
    const noMath = selectStreamdownPlugins({ math: false, mermaid: true })
    expect(noMath).not.toHaveProperty("math")
    expect(noMath).toHaveProperty("mermaid")
    expect(noMath).toHaveProperty("code")
    const noMermaid = selectStreamdownPlugins({ math: true, mermaid: false })
    expect(noMermaid).toHaveProperty("math")
    expect(noMermaid).not.toHaveProperty("mermaid")
    const none = selectStreamdownPlugins({ math: false, mermaid: false })
    expect(Object.keys(none).sort()).toEqual(["cjk", "code"])
    // Stable identity across calls — `<Streamdown>` memoises on `plugins`.
    expect(selectStreamdownPlugins({ math: false, mermaid: false })).toBe(none)
  })

  it("builds the code plugin for the selected theme pair and memoises it", () => {
    const github = selectStreamdownPlugins({ codeTheme: "github" })
    expect(github).not.toBe(streamdownPlugins)
    expect(github.code).not.toBe(streamdownPlugins.code)
    // `@streamdown/code` is stubbed under Jest; the stub records its options.
    expect((github.code as unknown as { options: { themes: unknown[] } }).options.themes).toEqual(
      chatCodeThemeInputs({ light: "github-light-default", dark: "github-dark-default" })
    )
    expect(selectStreamdownPlugins({ codeTheme: "github" })).toBe(github)
    // The default theme id resolves to the historical shared set.
    expect(selectStreamdownPlugins({ codeTheme: "one" })).toBe(streamdownPlugins)
    // Toggles and theme combine; the code plugin is shared across toggles.
    const githubNoMath = selectStreamdownPlugins({ codeTheme: "github", math: false })
    expect(githubNoMath).not.toHaveProperty("math")
    expect(githubNoMath.code).toBe(github.code)
  })

  it("forwards plugins, lineNumbers and the wrap class to Streamdown from the resolved knobs", () => {
    render(
      <StreamingTextPart
        text="x"
        isStreaming
        markdown={{ ...MARKDOWN_DEFAULTS, mermaid: false, codeLineNumbers: false, codeWrap: true }}
      />
    )
    const props = mockMessageResponse.mock.calls.at(-1)?.[0] as {
      plugins: Record<string, unknown> & { renderers?: unknown[] }
      lineNumbers: boolean
      className: string
    }
    expect(props.plugins).not.toHaveProperty("mermaid")
    // Mermaid off ⇒ no mermaid fence renderer either, so the fence streams
    // as code; the chart renderer stays, and A2UI always streams (ADR-0240).
    expect(props.plugins.renderers).toEqual([
      expect.objectContaining({ language: "chart" }),
      expect.objectContaining({ language: "diff" }),
      expect.objectContaining({ language: "a2ui" }),
    ])
    expect(props.plugins).toHaveProperty("math")
    expect(props.lineNumbers).toBe(false)
    expect(props.className).toContain("[&_pre]:whitespace-pre-wrap")
  })

  it("carries mathFontScale and mathAlign into the streaming class list", () => {
    // ADR-0127: both renderers read the SAME resolved knobs. This branch has no
    // per-expression wrapper to style, so the pair rides down as classes
    // `app/globals.css` resolves against KaTeX's elements. Before this, moving
    // either knob only took effect once the turn sealed — and the math visibly
    // jumped at that moment.
    render(
      <StreamingTextPart
        text="$$x^2$$"
        isStreaming
        markdown={{ ...MARKDOWN_DEFAULTS, mathFontScale: 1.2, mathAlign: "left" }}
      />
    )
    const props = mockMessageResponse.mock.calls.at(-1)?.[0] as { className: string }
    expect(props.className).toContain("chat-math-lg")
    expect(props.className).toContain("chat-math-left")
  })

  it("adds no math class at the default scale and alignment", () => {
    render(<StreamingTextPart text="$$x^2$$" isStreaming markdown={MARKDOWN_DEFAULTS} />)
    const props = mockMessageResponse.mock.calls.at(-1)?.[0] as { className: string }
    expect(props.className).not.toContain("chat-math-")
  })

  it("defaults to the full plugin set with line numbers and no wrap when no knobs are given", () => {
    render(<StreamingTextPart text="x" isStreaming />)
    const props = mockMessageResponse.mock.calls.at(-1)?.[0] as {
      plugins: Record<string, unknown>
      lineNumbers: boolean
      className: string
    }
    // The shared plugin set plus the app's mermaid fence renderer (ADR-0218).
    expect(props.plugins).toMatchObject({ ...streamdownPlugins })
    expect(props.plugins.renderers).toEqual([
      expect.objectContaining({ language: "mermaid" }),
      expect.objectContaining({ language: "chart" }),
      expect.objectContaining({ language: "diff" }),
      expect.objectContaining({ language: "a2ui" }),
    ])
    expect(props.lineNumbers).toBe(true)
    expect((props as unknown as { codeBlockMaxHeight: string }).codeBlockMaxHeight).toBe(
      "var(--rich-code-max-h)"
    )
    expect(props.className).not.toContain("whitespace-pre-wrap")
  })

  it("restyles exactly the Streamdown hooks Streamdown still ships (ADR-0218)", () => {
    // globals.css restyles the streaming code block through `data-streamdown`
    // attributes. Pin every name it uses against the installed Streamdown
    // bundle, so an upgrade that renames one fails here, not in the layout.
    const css = readFileSync(path.join(process.cwd(), "app/globals.css"), "utf8")
    const used = new Set(
      [...css.matchAll(/\[data-streamdown="([a-z-]+)"\]/g)].map((match) => match[1])
    )
    expect(used).toEqual(
      new Set(["code-block", "code-block-header", "code-block-actions", "code-block-body"])
    )
    // `streamdown` is mapped to a stub under Jest, so read the installed copy.
    const distDir = path.join(process.cwd(), "node_modules", "streamdown", "dist")
    const bundle = readdirSync(distDir)
      .filter((file) => file.endsWith(".js"))
      .map((file) => readFileSync(path.join(distDir, file), "utf8"))
      .join("\n")
    for (const name of used) {
      expect(bundle).toContain(`"data-streamdown":"${name}"`)
    }
  })

  it("keeps Streamdown's code toolbar inside the block that clips it, header on or off", () => {
    // Streamdown takes the toolbar out of the flow, so a negative offset or
    // margin puts it past the block's edge, unseen and out of reach.
    const distDir = path.join(process.cwd(), "node_modules", "streamdown", "dist")
    const bundle = readdirSync(distDir)
      .filter((file) => file.endsWith(".js"))
      .map((file) => readFileSync(path.join(distDir, file), "utf8"))
      .join("\n")
    expect(bundle).toMatch(
      /"pointer-events-none absolute [^"]*"\),children:\w+\("div",\{[^{}]*"data-streamdown":"code-block-actions"/
    )

    const css = readFileSync(path.join(process.cwd(), "app/globals.css"), "utf8")
    const rules = css
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .match(/^\[data-[^{}]*\{[^{}]*\}/gm)!
      .filter((rule) => rule.includes('[data-streamdown="code-block'))
    const { container } = render(
      <div>
        <style>{rules.join("\n")}</style>
        <div data-streamdown="code-block">
          <div data-streamdown="code-block-header" />
          <div>
            <div data-streamdown="code-block-actions" />
          </div>
        </div>
      </div>
    )
    const block = container.querySelector('[data-streamdown="code-block"]')!
    const [header, toolbar] = block.children
    expect(getComputedStyle(block).overflow).toBe("hidden")
    const box = () => {
      const { top, right, height, marginTop, marginBottom } = getComputedStyle(toolbar)
      return { top, right, height, margins: [marginTop, marginBottom] }
    }

    // Over the header row, centred in it.
    expect(getComputedStyle(header).height).toBe("2rem")
    expect(box()).toEqual({ top: "0px", right: "0.75rem", height: "2rem", margins: ["", ""] })
    // Floating over the top of the code.
    container.firstElementChild!.setAttribute("data-block-header", "off")
    expect(getComputedStyle(header).display).toBe("none")
    expect(box()).toEqual({
      top: "0.375rem",
      right: "0.375rem",
      height: "auto",
      margins: ["", ""],
    })
  })

  it("re-renders when only the markdown knobs change (memo comparator)", () => {
    const { rerender } = render(
      <StreamingTextPart text="same" isStreaming markdown={MARKDOWN_DEFAULTS} />
    )
    const calls = mockMessageResponse.mock.calls.length
    rerender(
      <StreamingTextPart
        text="same"
        isStreaming
        markdown={{ ...MARKDOWN_DEFAULTS, codeLineNumbers: false }}
      />
    )
    expect(mockMessageResponse.mock.calls.length).toBeGreaterThan(calls)
    expect(
      (mockMessageResponse.mock.calls.at(-1)?.[0] as { lineNumbers: boolean }).lineNumbers
    ).toBe(false)
  })

  it("threads the knobs into every finalized long-text section", () => {
    const text = Array.from({ length: 12 }, (_, i) => `para ${i}`).join("\n\n")
    const markdown = { ...MARKDOWN_DEFAULTS, math: false }
    render(<FinalizedLongTextPart text={text} markdown={markdown} />)
    expect(mockMarkdownRenderer).toHaveBeenCalled()
    for (const call of mockMarkdownRenderer.mock.calls) {
      expect((call[0] as { markdown?: unknown }).markdown).toBe(markdown)
    }
  })
})

describe("blockRendersCode", () => {
  it.each([
    ["```js\ncode\n```", true],
    ["~~~\ncode\n~~~", true],
    ["   ```\nindented fence\n```", true],
    // A `<pre>` the opening-fence-only check missed, so it was typeset-styled
    // for the whole stream and jumped the instant the turn finalised.
    ["- item\n  ```js\n  code\n  ```", true],
    ["1. step\n\n   ```\n   code\n   ```", true],
    ["> quoted\n> ```\n> code\n> ```", true],
    ["    const x = 1\n    return x", true],
    ["\tconst x = 1", true],
    ["a paragraph", false],
    ["`inline code` in prose", false],
    // Whole-block rule: a list with four-space continuations is prose and must
    // keep typeset's rhythm.
    ["- item\n    continued on the next line", false],
    ["", false],
  ])("classifies %p as %p", (content, expected) => {
    expect(blockRendersCode(content)).toBe(expected)
  })

  it("rejects a non-string block payload", () => {
    expect(blockRendersCode(undefined)).toBe(false)
    expect(blockRendersCode(42)).toBe(false)
  })
})
