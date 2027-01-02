/**
 * Cached, progressive Shiki highlighting for finalized chat code blocks.
 *
 * One pass colours both themes: every token carries `--shiki-light` and
 * `--shiki-dark`, and the stylesheet picks one. Long code is worked through in
 * chunks, only as far as somebody is looking, and the thread is handed back
 * after every step, so neither a 2600-line file nor a screenful of fences holds
 * it for long.
 *
 * The chat list is virtualized: rows outside the overscan window unmount and
 * remount as the user scrolls. Results are kept, so code seen before is
 * coloured on its first frame again. It mirrors the bespoke KaTeX cache in
 * `lib/latex/cache.ts`.
 *
 * The theme pair is the resolved `markdown.codeTheme` setting (ADR-0218;
 * `CHAT_CODE_THEME` by default), the same pair the streaming branch hands
 * Streamdown. It is baked into the cache key, so switching themes misses
 * instead of returning the previous theme's colours.
 */
import {
  bundledLanguages,
  getSingletonHighlighter,
  guessEmbeddedLanguages,
  isSpecialLang,
  type BundledLanguage,
  type GrammarState,
  type LanguageRegistration,
  type ThemedToken,
} from "shiki"
import { LruCache } from "@cognia/primitives"
import { CHAT_CODE_THEME, type ChatCodeThemePair } from "@/lib/chat/code-theme"
import { yieldToMain } from "@/lib/utils/yield-to-main"
import { chatCodeThemeInputs } from "./chat-code-themes"
import { findGrammarsByLanguage } from "@/lib/plugin/bridge/grammars-bridge"

export interface CodeToken {
  readonly text: string
  /** CSS variables for both themes, shared by the tokens that look the same. */
  readonly style: Readonly<Record<string, string>>
}

export type CodeLine = readonly CodeToken[]

/** The highlighting of one snippet, as far as it has got. */
export interface CodeHighlight {
  /** The coloured lines of a chunk, once they are ready. Always the same array. */
  chunk(index: number): readonly CodeLine[] | undefined
  /** Ask for the code up to and including chunk `index`, and be told when that one is ready. */
  watch(index: number, onReady: () => void): () => void
}

/** Lines that are highlighted, and drawn, as one piece. */
export const CODE_CHUNK_LINES = 50

/**
 * Characters tokenized before the thread is handed back. A grammar cannot stop
 * inside a line, so a longer one (minified code) stays in a single colour.
 */
export const MAX_TOKENIZED_CHARS = 4_000

/** Cut code into the texts of its chunks, without the line feeds between them. */
export function splitCodeChunks(code: string): { chunks: string[]; totalLines: number } {
  const text = code.replaceAll("\r\n", "\n")
  const chunks: string[] = []
  let totalLines = 1
  let chunkStart = 0
  for (let feed = text.indexOf("\n"); feed !== -1; feed = text.indexOf("\n", feed + 1)) {
    if (totalLines % CODE_CHUNK_LINES === 0) {
      chunks.push(text.slice(chunkStart, feed))
      chunkStart = feed + 1
    }
    totalLines++
  }
  chunks.push(text.slice(chunkStart))
  return { chunks, totalLines }
}

interface Engine {
  tokenize(
    lines: readonly string[],
    state: GrammarState | undefined
  ): { lines: ThemedToken[][]; state: GrammarState | undefined }
  /** What a token without a colour of its own is drawn in. */
  foreground: Readonly<Record<string, string>>
}

class Highlight implements CodeHighlight {
  /** Approximate UTF-16 string payload, not a measurement of total JS heap. */
  weight = 0
  /** No grammar could be used: the code stays plain. */
  failed = false
  private readonly sources: readonly string[]
  private readonly finished: CodeLine[][] = []
  private readonly watchers = new Set<{ index: number; onReady: () => void }>()
  private readonly styles = new Map<string, CodeToken["style"]>()
  private state: GrammarState | undefined

  constructor(
    private readonly code: string,
    private readonly language: string,
    private readonly theme: ChatCodeThemePair,
    private readonly onProgress: (highlight: Highlight) => void
  ) {
    this.sources = splitCodeChunks(code).chunks
  }

  chunk(index: number): readonly CodeLine[] | undefined {
    return this.finished[index]
  }

  watch(index: number, onReady: () => void): () => void {
    const watcher = { index, onReady }
    this.watchers.add(watcher)
    if (this.isWanted()) enqueue(this)
    return () => this.watchers.delete(watcher)
  }

  /** Does anybody still wait for a chunk that is not ready? */
  private isWanted(): boolean {
    if (this.failed || this.finished.length === this.sources.length) return false
    for (const { index } of this.watchers) if (index >= this.finished.length) return true
    return false
  }

  /** Work until nobody waits for more. A later `watch` carries on from there. */
  async run(): Promise<void> {
    if (!this.isWanted()) return
    try {
      const engine = await loadEngine(this.code, this.language, this.theme)
      while (this.isWanted()) await this.finishChunk(engine)
    } catch {
      this.failed = true
      this.onProgress(this)
    }
  }

  private async finishChunk(engine: Engine): Promise<void> {
    const index = this.finished.length
    const source = this.sources[index]!.split("\n")
    const lines: CodeLine[] = []
    for (let from = 0; from < source.length;) {
      let to = from
      let size = 0
      do size += source[to++]!.length
      while (to < source.length && size + source[to]!.length <= MAX_TOKENIZED_CHARS)
      const result = engine.tokenize(source.slice(from, to), this.state)
      this.state = result.state
      for (const line of result.lines) lines.push(this.toCodeLine(line, engine.foreground))
      from = to
      await yieldToMain()
    }
    this.finished[index] = lines
    this.onProgress(this)
    for (const watcher of [...this.watchers]) if (watcher.index === index) watcher.onReady()
  }

  private toCodeLine(tokens: readonly ThemedToken[], foreground: CodeToken["style"]): CodeLine {
    const line: { text: string; style: CodeToken["style"] }[] = []
    for (const { content, htmlStyle } of tokens) {
      const style = this.shareStyle(htmlStyle as Record<string, string> | undefined, foreground)
      const last = line.at(-1)
      // Blanks show no ink, so they join their neighbour unless that would
      // stretch a background or an underline over them.
      if (last && (last.style === style || (isBlank(content) && !isPainted(last.style)))) {
        last.text += content
      } else if (last && isBlank(last.text) && !isPainted(last.style) && !isPainted(style)) {
        last.text += content
        last.style = style
      } else {
        line.push({ text: content, style })
      }
    }
    for (const { text } of line) this.weight += 2 * text.length + TOKEN_WEIGHT
    return line
  }

  private shareStyle(
    style: Record<string, string> | undefined,
    foreground: CodeToken["style"]
  ): CodeToken["style"] {
    const key = style ? Object.entries(style).join(";") : ""
    if (!key) return foreground
    let shared = this.styles.get(key)
    if (!shared) this.styles.set(key, (shared = style!))
    return shared
  }
}

/** What a token costs besides its text. */
const TOKEN_WEIGHT = 64

const isBlank = (text: string) => !/\S/.test(text)
const isPainted = (style: CodeToken["style"]) =>
  Object.keys(style).some((name) => name.endsWith("-bg") || name.endsWith("-text-decoration"))

// Bounded to keep memory in check across very long sessions; deterministic by
// key, so eviction only ever costs a re-highlight, never correctness.
const cache = new LruCache<Highlight>(300, {
  maxWeight: 16 * 1024 * 1024,
  weigh: ({ weight }, key) => 2 * key.length + weight,
})

/**
 * Exact source identity is required: matching ends can hide different code in
 * the middle. Length-prefix the language so even embedded separators remain
 * unambiguous. The full source key counts toward the retained payload budget.
 */
function cacheKey(code: string, language: string, theme: ChatCodeThemePair): string {
  return `${theme.light}\0${theme.dark}\0${language.length}:${language}${code}`
}

/**
 * The highlighting of `code`, shared by every block that shows it. Nothing is
 * tokenized before somebody watches it.
 */
export function codeHighlight(
  code: string,
  language: string,
  theme: ChatCodeThemePair = CHAT_CODE_THEME
): CodeHighlight {
  const key = cacheKey(code, language, theme)
  let highlight = cache.get(key)
  if (!highlight) {
    highlight = new Highlight(code, language, theme, (progressed) => {
      // Evicted or cleared meanwhile: whoever draws it keeps it alive.
      if (cache.get(key) !== progressed) return
      // A failure is not kept: the next block with this code tries again.
      if (progressed.failed) cache.delete(key)
      else cache.set(key, progressed)
    })
    cache.set(key, highlight)
  }
  return highlight
}

/**
 * Highlights run one at a time.
 *
 * Tokenizing is CPU-bound, so N concurrent passes do not finish sooner than N
 * sequential ones — they interleave into one long stretch of work instead of N
 * shorter ones the browser can schedule around. Scrolling a code-heavy
 * transcript mounts a screenful of distinct fences at once.
 */
const queue = new Set<Highlight>()
let draining = false

function enqueue(highlight: Highlight): void {
  queue.add(highlight)
  if (!draining) void drain()
}

async function drain(): Promise<void> {
  draining = true
  // A set hands over what is added to it while it is walked.
  for (const highlight of queue) {
    queue.delete(highlight)
    await highlight.run()
  }
  draining = false
}

const isBundled = (language: string) =>
  isSpecialLang(language) || language in (bundledLanguages as Record<string, unknown>)

async function loadEngine(
  code: string,
  language: string,
  theme: ChatCodeThemePair
): Promise<Engine> {
  const inputs = chatCodeThemeInputs(theme)
  const highlighter = await getSingletonHighlighter({
    langs: isBundled(language) ? [language as BundledLanguage] : [],
    themes: inputs,
  })
  if (!isBundled(language)) await ensurePluginGrammarLoaded(language)
  const embedded = guessEmbeddedLanguages(code, language, highlighter)
  if (embedded.length) await highlighter.loadLanguage(...(embedded as BundledLanguage[]))

  const [light, dark] = inputs.map((input) => (typeof input === "string" ? input : input.name!))
  const themes = { light: light!, dark: dark! }
  return {
    foreground: {
      "--shiki-light": highlighter.getTheme(themes.light).fg,
      "--shiki-dark": highlighter.getTheme(themes.dark).fg,
    },
    tokenize(lines, grammarState) {
      const { tokens, grammarState: state } = highlighter.codeToTokens(lines.join("\n"), {
        lang: language as BundledLanguage,
        themes,
        defaultColor: false,
        grammarState,
        tokenizeMaxLineLength: MAX_TOKENIZED_CHARS,
      })
      return { lines: tokens, state }
    },
  }
}

// Languages already fed to the shiki singleton from plugin grammars, so a
// re-highlight doesn't re-load the grammar. A failed load records `false` so
// the fallback (plain rendering upstream) doesn't retry every keystroke.
const pluginGrammarLoads = new Map<string, Promise<boolean>>()

/**
 * Load a plugin-contributed TextMate grammar for `language` into shiki's
 * singleton highlighter (W5.1). No-op for languages without one.
 */
async function ensurePluginGrammarLoaded(language: string): Promise<boolean> {
  const existing = pluginGrammarLoads.get(language)
  if (existing) return existing
  const grammars = findGrammarsByLanguage(language)
  if (grammars.length === 0) return false
  const task = (async () => {
    try {
      const highlighter = await getSingletonHighlighter({
        themes: chatCodeThemeInputs(CHAT_CODE_THEME),
      })
      // The grammar payload IS a TextMate LanguageRegistration body; stamp
      // the language name so shiki can resolve `lang: language`.
      await highlighter.loadLanguage({
        ...(grammars[0].data as unknown as LanguageRegistration),
        name: language,
        scopeName: grammars[0].scopeName,
      })
      return true
    } catch {
      return false
    }
  })()
  pluginGrammarLoads.set(language, task)
  return task
}

/** Test-only: forget which plugin grammars were loaded. */
export function __resetPluginGrammarLoadsForTesting(): void {
  pluginGrammarLoads.clear()
}

/** Test/diagnostic helper — drop all cached highlights. */
export function clearHighlightCache(): void {
  cache.clear()
}
