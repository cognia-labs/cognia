import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { TooltipProvider } from "@/components/ui/tooltip"
import { CODE_AUTO_RENDER_MAX_LINES, CodeBlock } from "./code-block"
import { CODE_CHUNK_LINES, clearHighlightCache, codeHighlight } from "@/lib/shiki/highlight-cache"

// Every line is one token, coloured per theme, so what is drawn says by itself
// whether it came from the highlighter.
const tokenize = (code: string, _options?: unknown) => ({
  tokens: code
    .split("\n")
    .map((line) =>
      line
        ? [{ content: line, htmlStyle: { "--shiki-light": "#111111", "--shiki-dark": "#eeeeee" } }]
        : []
    ),
})
const codeToTokens = jest.fn(tokenize)
const getSingletonHighlighter = jest.fn(async (_options: unknown) => ({
  codeToTokens,
  getTheme: () => ({ fg: "#000000" }),
}))
jest.mock("shiki", () => ({
  bundledLanguages: { ts: true, javascript: true },
  isSpecialLang: () => false,
  guessEmbeddedLanguages: () => [],
  getSingletonHighlighter: (options: unknown) => getSingletonHighlighter(options),
}))

beforeEach(() => {
  clearHighlightCache()
  codeToTokens.mockReset().mockImplementation(tokenize)
})

function renderInProvider(ui: React.ReactElement) {
  return render(<TooltipProvider>{ui}</TooltipProvider>)
}

/** Highlight a snippet before anything draws it, as an earlier mount did. */
const highlighted = (code: string) =>
  new Promise<void>((resolve) => void codeHighlight(code, "ts").watch(0, resolve))

/** The texts of the coloured lines. */
const colouredLines = (root: ParentNode) =>
  Array.from(root.querySelectorAll<HTMLElement>(".shiki .line > span[style]"), (token) => {
    expect(token.style.getPropertyValue("--shiki-light")).toBe("#111111")
    expect(token.style.getPropertyValue("--shiki-dark")).toBe("#eeeeee")
    return token.textContent
  })

const shownCode = (root: ParentNode) => root.querySelector("pre code")!.textContent!

describe("CodeBlock", () => {
  it("copies full document content through the portal and can reveal a truncated tail", async () => {
    const toolbar = document.createElement("div")
    document.body.append(toolbar)
    const writeText = jest.fn().mockResolvedValue(undefined)
    Object.assign(navigator, { clipboard: { writeText } })
    const code = Array.from({ length: CODE_AUTO_RENDER_MAX_LINES + 1 }, (_, i) => `line-${i}`).join(
      "\n"
    )
    const view = renderInProvider(
      <CodeBlock
        code={code}
        isStreaming
        showLineNumbers={false}
        presentation="document"
        toolbarContainer={toolbar}
      />
    )
    try {
      expect(screen.getByRole("code")).not.toHaveTextContent(`line-${CODE_AUTO_RENDER_MAX_LINES}`)
      fireEvent.click(within(toolbar).getByRole("button", { name: "Copy code" }))
      await waitFor(() => expect(writeText).toHaveBeenCalledWith(code))
      fireEvent.click(screen.getByRole("button", { name: /show all/i }))
      expect(screen.getByRole("code")).toHaveTextContent(`line-${CODE_AUTO_RENDER_MAX_LINES}`)
    } finally {
      view.unmount()
      toolbar.remove()
    }
  })

  it("renders an unframed document with working controls in the host toolbar", async () => {
    const toolbar = document.createElement("div")
    document.body.append(toolbar)
    const view = renderInProvider(
      <CodeBlock
        code="original body"
        filename="source.log"
        presentation="document"
        toolbarContainer={toolbar}
      />
    )
    try {
      expect(screen.getByRole("code")).toHaveTextContent("original body")
      expect(view.container.querySelector("[data-rich-block]")).toBeNull()
      expect(screen.queryByText("source.log")).not.toBeInTheDocument()
      fireEvent.click(within(toolbar).getByRole("button", { name: "Enable word wrap" }))
      expect(within(toolbar).getByRole("button", { name: "Disable word wrap" })).toHaveAttribute(
        "aria-pressed",
        "true"
      )
      fireEvent.click(within(toolbar).getByRole("button", { name: "Hide line numbers" }))
      expect(within(toolbar).getByRole("button", { name: "Show line numbers" })).toBeVisible()
      expect(within(toolbar).getByRole("button", { name: "Copy code" })).toBeVisible()
      expect(
        within(toolbar).queryByRole("button", { name: /Download|full screen/i })
      ).not.toBeInTheDocument()
    } finally {
      view.unmount()
      toolbar.remove()
    }
  })

  it("renders the code text", () => {
    const { getByText } = renderInProvider(<CodeBlock code="const x = 1" language="ts" />)
    expect(getByText(/const x = 1/)).toBeInTheDocument()
  })

  it("renders the language label in the header", () => {
    const { container } = renderInProvider(<CodeBlock code="x = 1" language="python" />)
    expect(container.textContent).toContain("python")
  })

  it("falls back to plain-pre when no language is provided", () => {
    const { container } = renderInProvider(<CodeBlock code="just text" />)
    expect(container.querySelector("pre")).toBeTruthy()
  })

  it("marks the horizontal scroll container with the touch scroll affordance class", () => {
    const { container } = renderInProvider(<CodeBlock code="a very long line of code" />)
    // `.code-scroll-x` adds momentum scrolling + a coarse-pointer scrollbar so
    // the horizontal scroll is discoverable on touch.
    expect(container.querySelector(".code-scroll-x")).toBeTruthy()
  })

  it.each([true, false])(
    "keeps the code scroll region keyboard-reachable (isStreaming=%s)",
    async (isStreaming) => {
      await highlighted("const value = 1")
      const { container } = renderInProvider(
        <CodeBlock code="const value = 1" language="ts" isStreaming={isStreaming} />
      )
      expect(colouredLines(container)).toHaveLength(isStreaming ? 0 : 1)
      const region = screen.getByRole("region", { name: "Code in ts" })
      region.focus()
      expect(region).toHaveFocus()
      expect(within(region).getByRole("code")).toHaveTextContent("const value = 1")
    }
  )

  it("keeps the header toolbar reachable on coarse pointers (no hover on touch)", () => {
    const { container } = renderInProvider(<CodeBlock code="x = 1" language="python" />)
    // The toolbar is hover-revealed on desktop; `pointer-coarse:opacity-100`
    // keeps copy/download/fullscreen reachable on touch, where group-hover
    // never fires.
    const toolbar = container.querySelector(".pointer-coarse\\:opacity-100")
    expect(toolbar).toBeTruthy()
  })

  describe("isStreaming short-circuit (Stage 4)", () => {
    it("renders without crashing when isStreaming is true", () => {
      const { container } = renderInProvider(
        <CodeBlock code="const partial = 'still streaming…'" language="ts" isStreaming />
      )
      // Plain-pre fallback path: a <pre> element is in the tree.
      expect(container.querySelector("pre")).toBeTruthy()
      expect(container.textContent).toContain("still streaming")
    })

    it("colours the code only once it is no longer streaming", async () => {
      const block = (isStreaming: boolean) => (
        <TooltipProvider>
          <CodeBlock code="line one" language="ts" isStreaming={isStreaming} />
        </TooltipProvider>
      )
      const { container, rerender } = render(block(true))
      await act(async () => {})
      expect(codeToTokens).not.toHaveBeenCalled()
      expect(shownCode(container)).toBe("line one")
      rerender(block(false))
      await waitFor(() => expect(colouredLines(container)).toEqual(["line one"]))
    })
  })

  describe("highlight cache (flash-free remount)", () => {
    it("is coloured on the first paint when the snippet was highlighted before", async () => {
      await highlighted("const cached = 1")
      const { container } = renderInProvider(<CodeBlock code="const cached = 1" language="ts" />)
      expect(colouredLines(container)).toEqual(["const cached = 1"])
    })

    it("draws one tree for both themes", async () => {
      await highlighted("const once = 1")
      const { container } = renderInProvider(<CodeBlock code="const once = 1" language="ts" />)
      expect(container.querySelectorAll("pre")).toHaveLength(1)
      expect(container.textContent!.split("const once = 1")).toHaveLength(2)
    })

    it("never displays the previous snippet while a replacement highlight is pending", async () => {
      await highlighted("const original = 1")
      const { container, rerender } = renderInProvider(
        <CodeBlock code="const original = 1" language="ts" />
      )
      rerender(
        <TooltipProvider>
          <CodeBlock code="const replacement = 2" language="ts" />
        </TooltipProvider>
      )
      expect(shownCode(container)).toBe("const replacement = 2")
      expect(colouredLines(container)).toEqual([])
      await waitFor(() => expect(colouredLines(container)).toEqual(["const replacement = 2"]))
    })

    it.each(["loads", "fails"])("ignores an obsolete highlight that later %s", async (outcome) => {
      let open!: () => void
      const gate = new Promise<void>((resolve) => (open = resolve))
      const highlighter = await getSingletonHighlighter({})
      getSingletonHighlighter.mockImplementationOnce(async () => {
        await gate
        if (outcome === "fails") throw new Error("obsolete highlight failed")
        return highlighter
      })
      const { container, rerender } = renderInProvider(<CodeBlock code="obsolete" language="ts" />)
      rerender(
        <TooltipProvider>
          <CodeBlock code="current" language="ts" />
        </TooltipProvider>
      )
      open()
      await waitFor(() => expect(colouredLines(container)).toEqual(["current"]))
      expect(shownCode(container)).toBe("current")
      expect(codeToTokens).toHaveBeenCalledTimes(1)
    })

    it("keeps a snippet that cannot be highlighted readable", async () => {
      codeToTokens.mockImplementationOnce(() => {
        throw new Error("shiki boom")
      })
      const { container } = renderInProvider(<CodeBlock code="const broken = 3" language="ts" />)
      await waitFor(() => expect(codeToTokens).toHaveBeenCalled())
      await act(async () => {})
      expect(shownCode(container)).toBe("const broken = 3")
      expect(colouredLines(container)).toEqual([])
    })
  })

  // Regression: finalized code blocks default to `showLineNumbers`, and the
  // coloured path used to render *only* when line numbers were OFF.
  describe("syntax highlighting with line numbers", () => {
    it.each([true, false])("colours the code with line numbers %s", async (showLineNumbers) => {
      await highlighted("const n = 1")
      const { container } = renderInProvider(
        <CodeBlock code="const n = 1" language="ts" showLineNumbers={showLineNumbers} />
      )
      expect(colouredLines(container)).toEqual(["const n = 1"])
      expect(container.querySelectorAll(".code-line-numbers")).toHaveLength(showLineNumbers ? 1 : 0)
    })

    it("keeps the same lines and numbers without colours (streaming)", () => {
      const { container } = renderInProvider(
        <CodeBlock code={"a\n\nb"} language="ts" showLineNumbers isStreaming />
      )
      expect(container.querySelector(".code-line-numbers")).toBeInTheDocument()
      const lines = Array.from(container.querySelectorAll(".line"))
      expect(lines.map((line) => line.textContent)).toEqual(["a", "", "b"])
      expect(lines.map((line) => line.getAttribute("data-line"))).toEqual(["1", "2", "3"])
      expect(shownCode(container)).toBe("a\n\nb")
    })
  })

  describe("code longer than the screen", () => {
    let notify!: (inView: Record<number, boolean>) => void
    const observers = new Set<Element[]>()
    const OriginalObserver = globalThis.IntersectionObserver

    beforeEach(() => {
      observers.clear()
      globalThis.IntersectionObserver = class {
        private readonly targets: Element[] = []
        constructor(callback: (entries: unknown[]) => void) {
          observers.add(this.targets)
          notify = (inView) =>
            act(() =>
              callback(
                this.targets
                  .filter((target) => Number(target.getAttribute("data-code-chunk")) in inView)
                  .map((target) => ({
                    target,
                    isIntersecting: inView[Number(target.getAttribute("data-code-chunk"))],
                  }))
              )
            )
        }
        observe(target: Element) {
          this.targets.push(target)
        }
        disconnect() {
          observers.delete(this.targets)
        }
      } as unknown as typeof IntersectionObserver
    })
    afterEach(() => {
      globalThis.IntersectionObserver = OriginalObserver
    })

    const count = CODE_CHUNK_LINES * 6
    const code = Array.from({ length: count }, (_, index) => `line ${index}`).join("\n")
    const chunk = (root: ParentNode, index: number) =>
      root.querySelector(`[data-code-chunk="${index}"]`)!
    /** Chunks that are drawn line by line. */
    const drawn = (root: ParentNode) =>
      Array.from(root.querySelectorAll("[data-code-chunk]"))
        .filter((element) => element.querySelector(".line"))
        .map((element) => Number(element.getAttribute("data-code-chunk")))

    it("draws and highlights only the lines near the screen, and all of the text", async () => {
      const { container } = renderInProvider(<CodeBlock code={code} language="ts" />)
      expect(drawn(container)).toEqual([0, 1])
      expect(shownCode(container)).toBe(code)
      await waitFor(() => expect(colouredLines(container)).toHaveLength(CODE_CHUNK_LINES * 2))
      expect(codeToTokens).toHaveBeenCalledTimes(2)

      notify({ 0: false, 1: false, 3: true, 4: false })
      expect(drawn(container)).toEqual([2, 3, 4])
      expect(chunk(container, 3).querySelector(".line")).toHaveAttribute(
        "data-line",
        String(CODE_CHUNK_LINES * 3 + 1)
      )
      await waitFor(() => expect(colouredLines(container)).toHaveLength(CODE_CHUNK_LINES * 3))
      // One text node where nobody looks, and not a character more or less.
      expect(chunk(container, 0).childNodes).toHaveLength(1)
      expect(shownCode(container)).toBe(code)
      expect(codeToTokens).toHaveBeenCalledTimes(5)
    })

    it("keeps what it drew while the whole block is out of view", () => {
      const { container } = renderInProvider(<CodeBlock code={code} language="ts" />)
      notify({ 3: true })
      const line = chunk(container, 3).querySelector(".line")
      notify({ 3: false })
      expect(drawn(container)).toEqual([2, 3, 4])
      expect(chunk(container, 3).querySelector(".line")).toBe(line)
    })

    it("leaves the nodes a selection was made in alone until it is gone", () => {
      const { container } = renderInProvider(<CodeBlock code={code} language="ts" />)
      const anchor = chunk(container, 0).querySelectorAll(".line")[30].firstChild!
      const selection = document.getSelection()!
      selection.setBaseAndExtent(anchor, 2, chunk(container, 1).querySelector(".line")!, 0)
      notify({ 0: false, 1: false, 4: true })
      expect(drawn(container)).toEqual([0, 1, 2, 3, 4, 5])
      expect(anchor.isConnected).toBe(true)
      expect(selection.anchorNode).toBe(anchor)
      selection.removeAllRanges()
      notify({ 5: true })
      expect(drawn(container)).toEqual([3, 4, 5])
    })

    it("follows the lines that are added when everything is shown", () => {
      const huge = Array.from({ length: CODE_AUTO_RENDER_MAX_LINES + 1 }, () => "x").join("\n")
      const { container } = renderInProvider(<CodeBlock code={huge} isStreaming />)
      fireEvent.click(screen.getByRole("button", { name: /show all/i }))
      const last = CODE_AUTO_RENDER_MAX_LINES / CODE_CHUNK_LINES
      expect(observers.size).toBe(1)
      notify({ [last]: true })
      expect(drawn(container)).toEqual([last - 1, last])
    })

    it("watches the full-screen view by itself", () => {
      const { container } = renderInProvider(<CodeBlock code={code} language="ts" />)
      fireEvent.click(screen.getByRole("button", { name: "View fullscreen" }))
      const body = screen.getByTestId("code-fullscreen-body")
      expect(observers.size).toBe(2)
      notify({ 5: true })
      expect(drawn(body)).toEqual([4, 5])
      expect(drawn(container)).toEqual([0, 1])
      expect(shownCode(body)).toBe(code)
    })
  })

  describe("oversized blocks", () => {
    const hugeCode = Array.from(
      { length: CODE_AUTO_RENDER_MAX_LINES + 500 },
      (_, i) => `line ${i}`
    ).join("\n")

    it("renders only the first N lines of a huge block", () => {
      const { container } = renderInProvider(
        <CodeBlock code={hugeCode} showLineNumbers isStreaming />
      )

      const rows = shownCode(container).split("\n")
      expect(rows).toHaveLength(CODE_AUTO_RENDER_MAX_LINES)
      expect(rows.at(-1)).toBe(`line ${CODE_AUTO_RENDER_MAX_LINES - 1}`)
    })

    it("offers a way out and renders everything once taken", () => {
      const { container, getByRole } = renderInProvider(
        <CodeBlock code={hugeCode} showLineNumbers isStreaming />
      )

      fireEvent.click(getByRole("button", { name: /show all/i }))

      expect(shownCode(container)).toBe(hugeCode)
      // The escape hatch is spent, not sticky chrome.
      expect(container.textContent).not.toMatch(/Showing the first/i)
    })

    it("leaves a block at the limit untouched", () => {
      const atLimit = Array.from({ length: CODE_AUTO_RENDER_MAX_LINES }, (_, i) => `x${i}`).join(
        "\n"
      )
      const { container, queryByRole } = renderInProvider(
        <CodeBlock code={atLimit} showLineNumbers isStreaming />
      )

      expect(queryByRole("button", { name: /show all/i })).toBeNull()
      expect(shownCode(container)).toBe(atLimit)
    })

    it("counts CRLF and a trailing empty line at the truncation boundary", () => {
      const value = "row\r\n".repeat(CODE_AUTO_RENDER_MAX_LINES)
      const { container, getByRole } = renderInProvider(
        <CodeBlock code={value} showLineNumbers isStreaming />
      )
      const shown = Array(CODE_AUTO_RENDER_MAX_LINES).fill("row").join("\n")
      expect(shownCode(container)).toBe(shown)
      fireEvent.click(getByRole("button", { name: /show all/i }))
      expect(shownCode(container)).toBe(`${shown}\n`)
    })

    it("copies the whole block, not the truncated view", async () => {
      const writeText = jest.fn().mockResolvedValue(undefined)
      Object.assign(navigator, { clipboard: { writeText } })

      const { getAllByRole } = renderInProvider(<CodeBlock code={hugeCode} isStreaming />)
      const copyButton = getAllByRole("button").find((b) =>
        /copy/i.test(b.getAttribute("aria-label") ?? "")
      )!
      fireEvent.click(copyButton)

      await waitFor(() => expect(writeText).toHaveBeenCalled())
      // The cap is a render budget; the data is never truncated.
      expect(writeText).toHaveBeenCalledWith(hugeCode)
    })
  })

  describe("ADR-0218 frame options", () => {
    it("does not request another highlight when only the global colour mode flips", async () => {
      const { container } = renderInProvider(<CodeBlock code="const stable = 42" language="ts" />)
      await waitFor(() => expect(colouredLines(container)).toHaveLength(1))
      const before = container.querySelector(".line > span")
      const wasDark = document.documentElement.classList.contains("dark")
      try {
        await act(async () => void document.documentElement.classList.toggle("dark"))
        expect(container.querySelector(".line > span")).toBe(before)
        expect(codeToTokens).toHaveBeenCalledTimes(1)
      } finally {
        document.documentElement.classList.toggle("dark", wasDark)
      }
    })

    it("highlights with the theme pair it is given, and again when it changes", async () => {
      const block = (theme?: { light: string; dark: string }) => (
        <TooltipProvider>
          <CodeBlock code="const themed = 1" language="ts" theme={theme} />
        </TooltipProvider>
      )
      const { container, rerender } = render(block({ light: "nord", dark: "dracula" }))
      await waitFor(() => expect(colouredLines(container)).toHaveLength(1))
      expect(codeToTokens).toHaveBeenLastCalledWith(
        "const themed = 1",
        expect.objectContaining({ themes: { light: "nord", dark: "dracula" } })
      )
      // An equal pair is the same theme.
      rerender(block({ light: "nord", dark: "dracula" }))
      await act(async () => {})
      expect(codeToTokens).toHaveBeenCalledTimes(1)
      rerender(block({ light: "nord", dark: "monokai" }))
      await waitFor(() => expect(codeToTokens).toHaveBeenCalledTimes(2))
      expect(codeToTokens).toHaveBeenLastCalledWith(
        "const themed = 1",
        expect.objectContaining({ themes: { light: "nord", dark: "monokai" } })
      )
    })

    it("caps the body height only when asked", () => {
      const { container, rerender } = renderInProvider(
        <CodeBlock code={"a\nb"} language="ts" isStreaming capHeight />
      )
      const body = () => container.querySelector("[data-rich-block-body]")!
      expect(body().className).toContain("max-h-(--rich-code-max-h)")
      rerender(
        <TooltipProvider>
          <CodeBlock code={"a\nb"} language="ts" isStreaming />
        </TooltipProvider>
      )
      expect(body().className).not.toContain("max-h-(--rich-code-max-h)")
    })

    it("puts extra actions in the header toolbar", () => {
      renderInProvider(
        <CodeBlock
          code={"a\nb"}
          language="ts"
          isStreaming
          extraActions={<button type="button">extra</button>}
        />
      )
      const toolbar = screen.getByRole("button", { name: "extra" }).parentElement!
      expect(toolbar).toHaveAttribute("data-message-rich-control")
    })
  })

  describe("compact density", () => {
    it("packs tighter chrome than the standalone prose variant", () => {
      const { container } = renderInProvider(
        <CodeBlock code={"a\nb"} language="ts" isStreaming compact />
      )
      const figure = container.querySelector('[role="figure"]')!
      expect(figure.className).toContain("my-1")
      expect(figure.className).toContain("rounded-md")
      expect(figure.className).not.toContain("my-3")
      // Slim header + tight code padding; controls shrink too (the shared
      // RichBlockFrame / RichBlockAction compact metrics, ADR-0218).
      const header = figure.querySelector("[data-rich-block-header]")!
      expect(header.className).toContain("h-7")
      const button = header.querySelector("button")!
      expect(button.className).toContain("size-5")
      // The glyph size is set from the button (`[&_svg]:size-*`), which also
      // outranks Button's own 16px svg default.
      expect(button.className).toContain("[&_svg]:size-3")
      expect(container.querySelector("pre")?.className).toContain(
        "p-[calc(--spacing(2.5)*var(--cs-pad,1))]"
      )
      expect(container.querySelector("pre")?.className).toContain("text-xs")
    })

    it("keeps the loose prose chrome by default", () => {
      const { container } = renderInProvider(<CodeBlock code={"a\nb"} language="ts" isStreaming />)
      const figure = container.querySelector('[role="figure"]')!
      // Prose blocks take their gap from the block-density setting.
      expect(figure.className).toContain("my-(--rich-block-gap)")
      expect(figure).toHaveAttribute("data-rich-block", "code")
      expect(figure.querySelector("[data-rich-block-header]")?.className).toContain("h-8")
      expect(container.querySelector("pre")?.className).toContain(
        "p-[calc(--spacing(4)*var(--cs-pad,1))]"
      )
    })
  })

  // ADR-0127: `wrapLines` / `showLineNumbers` are settings-driven defaults;
  // the toolbar toggles are per-block overrides layered on top, so a settings
  // change after mount still reaches an untouched block.
  describe("settings-driven defaults with per-block override", () => {
    const isWrapped = (container: HTMLElement) =>
      container.querySelector("pre")!.classList.contains("whitespace-pre-wrap")

    it("wraps by default when wrapLines is set and follows a later prop change", async () => {
      const { container, rerender } = renderInProvider(
        <CodeBlock code="const a = 1" language="ts" wrapLines />
      )
      await waitFor(() => expect(isWrapped(container)).toBe(true))
      rerender(
        <TooltipProvider>
          <CodeBlock code="const a = 1" language="ts" wrapLines={false} />
        </TooltipProvider>
      )
      await waitFor(() => expect(isWrapped(container)).toBe(false))
    })

    it("a toolbar toggle overrides the default until the block remounts", async () => {
      const { container, getByRole } = renderInProvider(
        <CodeBlock code="const a = 1" language="ts" />
      )
      await waitFor(() => expect(isWrapped(container)).toBe(false))
      fireEvent.click(getByRole("button", { name: "Enable word wrap" }))
      await waitFor(() => expect(isWrapped(container)).toBe(true))
      // The override sticks even when the default flips underneath it.
      expect(getByRole("button", { name: "Disable word wrap" })).toHaveAttribute(
        "aria-pressed",
        "true"
      )
    })
  })

  describe("gutter numbering", () => {
    const numbers = (root: ParentNode) =>
      Array.from(root.querySelectorAll(".code-line-numbers .line"), (line) =>
        line.getAttribute("data-line")
      )
    const gutterWidth = (root: ParentNode) =>
      root.querySelector<HTMLElement>(".code-line-numbers")!.style.getPropertyValue("--code-gutter")

    it.each([true, false])("starts at startLineNumber (isStreaming=%s)", async (isStreaming) => {
      await highlighted("a\nb")
      const { container } = renderInProvider(
        <CodeBlock code={"a\nb"} language="ts" isStreaming={isStreaming} startLineNumber={40} />
      )
      expect(numbers(container)).toEqual(["40", "41"])
    })

    it("is as wide as the last number, for every line of the code", () => {
      const block = (code: string, startLineNumber?: number) => (
        <TooltipProvider>
          <CodeBlock code={code} startLineNumber={startLineNumber} />
        </TooltipProvider>
      )
      const { container, rerender } = render(block("a"))
      expect(gutterWidth(container)).toBe("2ch")
      rerender(block("a\nb", 99))
      expect(gutterWidth(container)).toBe("3ch")
      // The hidden tail counts too, so showing it does not move the code.
      rerender(block("x\n".repeat(CODE_AUTO_RENDER_MAX_LINES * 5)))
      expect(gutterWidth(container)).toBe("5ch")
    })
  })

  describe("surface", () => {
    it.each([true, false])(
      "paints the theme-token surface, not Shiki's background (isStreaming=%s)",
      async (isStreaming) => {
        await highlighted("const s = 1")
        renderInProvider(<CodeBlock code="const s = 1" language="ts" isStreaming={isStreaming} />)
        const surface = screen.getByRole("region", { name: "Code in ts" })
        expect(surface.className).toContain("bg-muted/40")
        expect(surface.style.backgroundColor).toBe("")
      }
    )
  })

  describe("fullscreen", () => {
    it("opens a viewer with the filename, language badge and the block's stats", () => {
      const { getByRole, getByTestId } = renderInProvider(
        <CodeBlock code={"a\nbb\nccc"} language="javascript" filename="count.mjs" isStreaming />
      )
      fireEvent.click(getByRole("button", { name: "View fullscreen" }))
      expect(getByTestId("code-fullscreen-header")).toHaveTextContent("count.mjs")
      expect(getByTestId("code-fullscreen-language")).toHaveTextContent("javascript")
      expect(getByTestId("code-fullscreen-stats")).toHaveTextContent("3 lines • 8 characters")
      expect(getByTestId("code-fullscreen-body")).toHaveTextContent("ccc")
    })

    it("counts every line in the stats, not just the rendered slice", () => {
      const huge = Array.from({ length: CODE_AUTO_RENDER_MAX_LINES + 5 }, () => "x").join("\n")
      const { getByRole, getByTestId } = renderInProvider(
        <CodeBlock code={huge} isStreaming showLineNumbers={false} />
      )
      fireEvent.click(getByRole("button", { name: "View fullscreen" }))
      // ICU may group the thousands; the count is what matters.
      expect(getByTestId("code-fullscreen-stats").textContent?.replace(/,/g, "")).toContain(
        `${CODE_AUTO_RENDER_MAX_LINES + 5} lines`
      )
    })

    it("closes from the header's own close button", async () => {
      const { getByRole, getByTestId, queryByTestId } = renderInProvider(
        <CodeBlock code="a" language="ts" isStreaming />
      )
      fireEvent.click(getByRole("button", { name: "View fullscreen" }))
      fireEvent.click(getByTestId("code-fullscreen-close"))
      await waitFor(() => expect(queryByTestId("code-fullscreen")).not.toBeInTheDocument())
    })
  })
})
