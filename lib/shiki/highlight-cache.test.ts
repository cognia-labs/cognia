// The project-wide mock has no tokenizer, and Shiki itself cannot load in Jest.
// `highlight-cache.heavy.test.ts` runs the real one.
const codeToTokens = jest.fn()
const loadLanguage = jest.fn()
const getSingletonHighlighter = jest.fn()
const guessEmbeddedLanguages = jest.fn()
jest.mock("shiki", () => ({
  bundledLanguages: { ts: true, js: true, python: true, markdown: true },
  isSpecialLang: (language: string) => language === "text",
  guessEmbeddedLanguages: (...args: unknown[]) => guessEmbeddedLanguages(...args),
  getSingletonHighlighter: (...args: unknown[]) => getSingletonHighlighter(...args),
}))

import { chatCodeThemeInputs } from "./chat-code-themes"
import { CHAT_CODE_THEME } from "@/lib/chat/code-theme"
import {
  CODE_CHUNK_LINES,
  MAX_TOKENIZED_CHARS,
  __resetPluginGrammarLoadsForTesting,
  clearHighlightCache,
  codeHighlight,
  splitCodeChunks,
  type CodeHighlight,
} from "./highlight-cache"
import { registerGrammar, __resetGrammarsForTesting } from "@/lib/plugin/bridge/grammars-bridge"

type Token = { content: string; htmlStyle?: Record<string, string> }

/** Words in one colour each, blanks without any, and the lines seen so far as the state. */
function tokenize(code: string, { grammarState = 0 }: { grammarState?: number } = {}) {
  const lines = code.split("\n")
  const tokens = lines.map((line) =>
    (line.match(/\s+|\S+/g) ?? []).map((content): Token => ({
      content,
      htmlStyle: content.trim() ? { "--shiki-light": `l-${content}` } : {},
    }))
  )
  return { tokens, grammarState: grammarState + lines.length }
}

/** Watch chunk `index` until it is there. */
const ready = (highlight: CodeHighlight, index = 0) =>
  new Promise<void>((resolve) => {
    const stop = highlight.watch(index, () => {
      stop()
      resolve()
    })
    if (highlight.chunk(index)) {
      stop()
      resolve()
    }
  })

/** Let everything that can run without being waited for run. */
const settle = async () => {
  for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setTimeout(resolve, 0))
}

const textOf = (highlight: CodeHighlight, index = 0) =>
  highlight.chunk(index)?.map((line) => line.map(({ text }) => text).join(""))

const numbered = (count: number) =>
  Array.from({ length: count }, (_, index) => `line ${index}`).join("\n")

beforeEach(() => {
  clearHighlightCache()
  __resetPluginGrammarLoadsForTesting()
  __resetGrammarsForTesting()
  codeToTokens.mockReset().mockImplementation(tokenize)
  loadLanguage.mockReset()
  guessEmbeddedLanguages.mockReset().mockReturnValue([])
  getSingletonHighlighter.mockReset().mockResolvedValue({
    codeToTokens,
    loadLanguage,
    getTheme: (name: string) => ({ fg: `fg-${name}` }),
  })
})

describe("splitCodeChunks", () => {
  it.each([0, 1, CODE_CHUNK_LINES - 1, CODE_CHUNK_LINES, CODE_CHUNK_LINES + 1, 130])(
    "cuts %i line feeds into chunks that join back to the code",
    (feeds) => {
      const code = Array.from({ length: feeds + 1 }, (_, line) => `l${line}`).join("\n")
      const { chunks, totalLines } = splitCodeChunks(code)
      expect(totalLines).toBe(feeds + 1)
      expect(chunks.join("\n")).toBe(code)
      expect(chunks).toHaveLength(Math.ceil((feeds + 1) / CODE_CHUNK_LINES))
      for (const chunk of chunks.slice(0, -1)) {
        expect(chunk.split("\n")).toHaveLength(CODE_CHUNK_LINES)
      }
    }
  )

  it("counts a trailing empty line and drops only the carriage return of a CRLF", () => {
    expect(splitCodeChunks("a\r\nb\rc\r\n")).toEqual({ chunks: ["a\nb\rc\n"], totalLines: 3 })
    expect(splitCodeChunks("")).toEqual({ chunks: [""], totalLines: 1 })
  })
})

describe("codeHighlight", () => {
  it("colours both themes in one pass", async () => {
    const highlight = codeHighlight("const x", "ts")
    expect(highlight.chunk(0)).toBeUndefined()
    await ready(highlight)
    expect(highlight.chunk(0)).toEqual([
      [
        { text: "const ", style: { "--shiki-light": "l-const" } },
        { text: "x", style: { "--shiki-light": "l-x" } },
      ],
    ])
    const [light, dark] = chatCodeThemeInputs(CHAT_CODE_THEME) as Array<{ name: string }>
    expect(getSingletonHighlighter).toHaveBeenCalledWith({ langs: ["ts"], themes: [light, dark] })
    expect(codeToTokens).toHaveBeenCalledTimes(1)
    expect(codeToTokens).toHaveBeenCalledWith(
      "const x",
      expect.objectContaining({
        lang: "ts",
        themes: { light: light.name, dark: dark.name },
        defaultColor: false,
      })
    )
  })

  it("does nothing until somebody watches", async () => {
    codeHighlight("const x", "ts")
    await settle()
    expect(getSingletonHighlighter).not.toHaveBeenCalled()
  })

  it("is the same object for the same code, theme and language, ready or not", async () => {
    const first = codeHighlight("same", "ts")
    const second = codeHighlight("same", "ts")
    expect(second).toBe(first)
    await Promise.all([ready(first), ready(second)])
    const lines = first.chunk(0)
    expect(codeHighlight("same", "ts").chunk(0)).toBe(lines)
    expect(codeToTokens).toHaveBeenCalledTimes(1)
  })

  it("is another one for another language or another theme pair", async () => {
    const github = { light: "github-light-default", dark: "github-dark-default" }
    const ts = codeHighlight("value", "ts")
    const python = codeHighlight("value", "python")
    const themed = codeHighlight("value", "ts", github)
    expect(new Set([ts, python, themed]).size).toBe(3)
    await ready(themed)
    expect(getSingletonHighlighter).toHaveBeenCalledWith({
      langs: ["ts"],
      themes: chatCodeThemeInputs(github),
    })
  })

  it.each([false, true])(
    "keeps equal-length snippets with identical ends distinct (concurrent=%s)",
    async (concurrent) => {
      const first = codeHighlight("x".repeat(100) + "FIRST" + "y".repeat(100), "ts")
      const second = codeHighlight("x".repeat(100) + "OTHER" + "y".repeat(100), "ts")
      if (concurrent) await Promise.all([ready(first), ready(second)])
      else {
        await ready(first)
        await ready(second)
      }
      expect(textOf(first)![0]).toContain("FIRST")
      expect(textOf(second)![0]).toContain("OTHER")
    }
  )

  it("draws a token without a colour in the theme's own foreground", async () => {
    codeToTokens.mockReturnValue({ tokens: [[{ content: "plain", htmlStyle: {} }]] })
    const highlight = codeHighlight("plain", "text")
    await ready(highlight)
    expect(getSingletonHighlighter).toHaveBeenCalledWith(
      expect.objectContaining({ langs: ["text"] })
    )
    const [light, dark] = chatCodeThemeInputs(CHAT_CODE_THEME) as Array<{ name: string }>
    expect(highlight.chunk(0)![0][0].style).toEqual({
      "--shiki-light": `fg-${light.name}`,
      "--shiki-dark": `fg-${dark.name}`,
    })
  })

  it("joins tokens that look the same, and blanks unless they would show", async () => {
    const red = { "--shiki-light": "red" }
    const marked = { "--shiki-light": "red", "--shiki-light-text-decoration": "underline" }
    codeToTokens.mockReturnValue({
      tokens: [
        [
          { content: "  ", htmlStyle: {} },
          { content: "a", htmlStyle: { ...red } },
          { content: "b", htmlStyle: { ...red } },
          { content: " ", htmlStyle: {} },
          { content: "c", htmlStyle: marked },
          { content: " ", htmlStyle: {} },
          { content: "d", htmlStyle: marked },
        ],
      ],
    })
    const highlight = codeHighlight("  ab c d", "ts")
    await ready(highlight)
    const [line] = highlight.chunk(0)!
    expect(line.map(({ text }) => text)).toEqual(["  ab ", "c", " ", "d"])
    expect(line[0].style).toEqual(red)
    expect(line[1].style).toBe(line[3].style)
  })
})

describe("progress", () => {
  const long = numbered(CODE_CHUNK_LINES * 4)

  it("goes only as far as it is watched, and carries the grammar on from there", async () => {
    const highlight = codeHighlight(long, "ts")
    await ready(highlight, 1)
    await settle()
    expect(codeToTokens).toHaveBeenCalledTimes(2)
    expect(textOf(highlight, 1)![0]).toBe(`line ${CODE_CHUNK_LINES}`)
    expect(highlight.chunk(2)).toBeUndefined()

    await ready(highlight, 3)
    expect(codeToTokens.mock.calls.map(([, { grammarState }]) => grammarState)).toEqual([
      undefined,
      CODE_CHUNK_LINES,
      CODE_CHUNK_LINES * 2,
      CODE_CHUNK_LINES * 3,
    ])
  })

  it("stops when nobody watches any more, and resumes", async () => {
    const highlight = codeHighlight(long, "ts")
    const onReady = jest.fn()
    const stop = highlight.watch(3, onReady)
    await ready(highlight, 0)
    stop()
    await settle()
    expect(highlight.chunk(3)).toBeUndefined()
    await ready(highlight, 3)
    expect(onReady).not.toHaveBeenCalled()
    expect(codeToTokens).toHaveBeenCalledTimes(4)
  })

  it("tells a watcher once, when its own chunk is ready", async () => {
    const highlight = codeHighlight(long, "ts")
    const ready0 = jest.fn()
    const ready2 = jest.fn(() => expect(highlight.chunk(2)).toBeDefined())
    highlight.watch(0, ready0)
    highlight.watch(2, ready2)
    await settle()
    expect(ready0).toHaveBeenCalledTimes(1)
    expect(ready2).toHaveBeenCalledTimes(1)
  })

  it("hands the thread back between pieces of bounded size", async () => {
    // Two lines fit together, a third does not, and one alone is over the limit.
    const wide = "x".repeat(MAX_TOKENIZED_CHARS * 0.4)
    const code = [wide, wide, wide, "y".repeat(MAX_TOKENIZED_CHARS + 1), "z"].join("\n")
    const turns: number[] = []
    let turn = 0
    const timer = setInterval(() => turn++, 0)
    codeToTokens.mockImplementation((text, options) => {
      turns.push(turn)
      return tokenize(text, options)
    })
    const highlight = codeHighlight(code, "ts")
    await ready(highlight)
    clearInterval(timer)
    expect(codeToTokens.mock.calls.map(([text]) => text.split("\n").length)).toEqual([2, 1, 1, 1])
    expect(codeToTokens.mock.calls[0][1]).toMatchObject({
      tokenizeMaxLineLength: MAX_TOKENIZED_CHARS,
    })
    expect(new Set(turns).size).toBe(turns.length)
    expect(textOf(highlight)!.join("\n")).toBe(code)
  })

  it("works on one snippet at a time", async () => {
    // N concurrent tokenisations do not finish sooner than N sequential ones;
    // they fuse into one long main-thread block. Scrolling a code-heavy
    // transcript mounts a screenful of distinct fences at once.
    const order: string[] = []
    codeToTokens.mockImplementation((text: string, options) => {
      order.push(text[0])
      return tokenize(text, options)
    })
    const snippet = (name: string) =>
      Array(CODE_CHUNK_LINES * 2)
        .fill(name)
        .join("\n")
    await Promise.all(["a", "b", "c"].map((name) => ready(codeHighlight(snippet(name), "ts"), 1)))
    expect(order).toEqual(["a", "a", "b", "b", "c", "c"])
  })
})

describe("what is kept", () => {
  /** Code whose tokens weigh about a quarter of the budget. */
  const heavy = async (name: string) => {
    codeToTokens.mockReturnValueOnce({
      tokens: [[{ content: "x".repeat(2_000_000), htmlStyle: {} }]],
    })
    const highlight = codeHighlight(name, "ts")
    await ready(highlight)
    return highlight
  }

  it("evicts by weight while keeping recently reused code", async () => {
    const first = await heavy("first")
    const second = await heavy("second")
    await heavy("third")
    await heavy("fourth")
    expect(codeHighlight("first", "ts")).toBe(first)
    await heavy("fifth")
    expect(codeHighlight("first", "ts")).toBe(first)
    expect(codeHighlight("second", "ts")).not.toBe(second)
  })

  it("finishes oversized code without retaining it or evicting useful code", async () => {
    const small = codeHighlight("small", "ts")
    await ready(small)
    codeToTokens.mockReturnValue({
      tokens: [[{ content: "x".repeat(9_000_000), htmlStyle: {} }]],
    })
    const huge = codeHighlight("huge", "ts")
    await ready(huge)
    expect(huge.chunk(0)).toBeDefined()
    expect(codeHighlight("huge", "ts")).not.toBe(huge)
    expect(codeHighlight("small", "ts")).toBe(small)
  })

  it("counts the source against the budget", () => {
    const source = "x".repeat(9 * 1024 * 1024)
    expect(codeHighlight(source, "ts")).not.toBe(codeHighlight(source, "ts"))
  })

  it("keeps at most 300 snippets", () => {
    const kept = Array.from({ length: 301 }, (_, index) => codeHighlight(`small-${index}`, "ts"))
    expect(codeHighlight("small-300", "ts")).toBe(kept[300])
    expect(codeHighlight("small-1", "ts")).toBe(kept[1])
    expect(codeHighlight("small-0", "ts")).not.toBe(kept[0])
  })

  it("does not put unfinished work back into a cleared cache", async () => {
    const active = codeHighlight(numbered(CODE_CHUNK_LINES * 2), "ts")
    const queued = codeHighlight("queued", "ts")
    const work = Promise.all([ready(active, 1), ready(queued)])
    await ready(active, 0)
    clearHighlightCache()
    await work
    expect(codeHighlight(numbered(CODE_CHUNK_LINES * 2), "ts")).not.toBe(active)
    expect(codeHighlight("queued", "ts")).not.toBe(queued)
  })

  it("leaves code plain when it cannot be highlighted, and tries again for the next block", async () => {
    codeToTokens.mockImplementationOnce(() => {
      throw new Error("shiki boom")
    })
    const broken = codeHighlight("boom", "ts")
    const onReady = jest.fn()
    broken.watch(0, onReady)
    const fine = codeHighlight("fine", "ts")
    await ready(fine)
    expect(onReady).not.toHaveBeenCalled()
    expect(broken.chunk(0)).toBeUndefined()

    const again = codeHighlight("boom", "ts")
    expect(again).not.toBe(broken)
    await ready(again)
    expect(textOf(again)).toEqual(["boom"])
  })
})

describe("languages", () => {
  it("loads the languages a document embeds", async () => {
    guessEmbeddedLanguages.mockReturnValue(["ts"])
    await ready(codeHighlight("```ts\na\n```", "markdown"))
    expect(loadLanguage).toHaveBeenCalledWith("ts")
  })

  // W5.1: plugin grammar loading through the shiki singleton.
  it("loads a registered plugin grammar for a non-bundled language once", async () => {
    // Shiki refuses a highlighter for a name outside its bundle.
    getSingletonHighlighter.mockImplementation(async ({ langs = [] }: { langs?: string[] }) => {
      if (langs.includes("svelte")) throw new Error("Language `svelte` is not in the bundle")
      return { codeToTokens, loadLanguage, getTheme: () => ({ fg: "ink" }) }
    })
    registerGrammar({
      pluginId: "p1",
      scopeName: "source.svelte",
      language: "svelte",
      grammarPath: "syntaxes/svelte.json",
      payload: JSON.stringify({ scopeName: "source.svelte", patterns: [] }),
    })
    const highlight = codeHighlight("<div/>", "svelte")
    await ready(highlight)
    await ready(codeHighlight("<span/>", "svelte"))
    expect(textOf(highlight)).toEqual(["<div/>"])
    expect(loadLanguage).toHaveBeenCalledTimes(1)
    expect(loadLanguage).toHaveBeenCalledWith(
      expect.objectContaining({ name: "svelte", scopeName: "source.svelte" })
    )
  })

  it("does not load a grammar for bundled or unknown languages", async () => {
    await ready(codeHighlight("x", "ts"))
    await ready(codeHighlight("y", "not-a-language"))
    expect(loadLanguage).not.toHaveBeenCalled()
  })
})
