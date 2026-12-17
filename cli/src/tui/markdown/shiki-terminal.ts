/** The same grammar store serves the pager, approval and both transcript layouts.
 * Do not import the full Shiki bundle into CLI builds. */
import { useSyncExternalStore } from "react"
import { LruCache } from "@cognia/primitives/lru-cache"
import type { TerminalSpan } from "../render/terminal-block"
import { langFromPath } from "./highlight"

const grammars = {
  typescript: () => import("shiki/langs/typescript.mjs"),
  tsx: () => import("shiki/langs/tsx.mjs"),
  javascript: () => import("shiki/langs/javascript.mjs"),
  jsx: () => import("shiki/langs/jsx.mjs"),
  rust: () => import("shiki/langs/rust.mjs"),
  python: () => import("shiki/langs/python.mjs"),
  go: () => import("shiki/langs/go.mjs"),
  json: () => import("shiki/langs/json.mjs"),
  bash: () => import("shiki/langs/bash.mjs"),
  html: () => import("shiki/langs/html.mjs"),
  css: () => import("shiki/langs/css.mjs"),
  yaml: () => import("shiki/langs/yaml.mjs"),
}

export function diffLanguage(filePath: string) {
  return /\.(jsx|tsx)$/i.exec(filePath)?.[1].toLowerCase() ?? langFromPath(filePath)
}

async function loadCore() {
  const [{ createHighlighterCore }, { createJavaScriptRegexEngine }, dark, light] =
    await Promise.all([
      import("shiki/core"),
      import("shiki/engine/javascript"),
      import("shiki/themes/github-dark-default.mjs"),
      import("shiki/themes/github-light-default.mjs"),
    ])
  return createHighlighterCore({
    themes: [dark.default, light.default],
    langs: [],
    engine: createJavaScriptRegexEngine(),
  })
}
let core: ReturnType<typeof loadCore> | undefined
let loaded: ReadonlySet<string> = new Set<string>()
const ready = new Map<string, Awaited<ReturnType<typeof loadCore>>>()
const loading = new Map<string, Promise<void>>()
const listeners = new Set<() => void>()
const tokens = new LruCache<TerminalSpan[][]>(128, {
  maxWeight: 4_000_000,
  weigh: (lines, key) => key.length * 4 + lines.reduce((sum, line) => sum + line.length * 100, 0),
})

export function subscribeDiffLanguage(listener: () => void) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** A newly loaded grammar refreshes only subscribed views of that language.
 * The virtualized transcript watches the set, then revises only diff keys. */
export function useDiffLanguage(): ReadonlySet<string>
export function useDiffLanguage(lang: string): boolean
export function useDiffLanguage(lang?: string) {
  const snapshot = () => (lang === undefined ? loaded : ready.has(lang))
  return useSyncExternalStore(subscribeDiffLanguage, snapshot, snapshot)
}

export function prepareDiffLanguage(lang: string): Promise<void> | undefined {
  if (!Object.hasOwn(grammars, lang)) return
  const pending = loading.get(lang)
  if (pending) return pending
  const load = grammars[lang as keyof typeof grammars]
  const job = Promise.all([(core ??= loadCore()), load()])
    .then(async ([highlighter, grammar]) => {
      await highlighter.loadLanguage(grammar.default)
      ready.set(lang, highlighter)
      loaded = new Set(ready.keys())
      for (const notify of listeners) notify()
    })
    .catch(() => {
      /* Unavailable grammar or engine: keep the classic renderer. */
    })
  loading.set(lang, job)
  return job
}

/** Only bounded highlights are performed synchronously. Cold renders use
 * cli-highlight while the lazy engine and selected grammar warm up. */
export function shikiLines(
  source: string,
  lang: string,
  mode: "dark" | "light",
  side: "old" | "new" = "new"
): TerminalSpan[][] | undefined {
  if (source.length > 16_384 || /[\r\u001b]/.test(source)) return
  const key = side + "\0" + mode + "\0" + lang + "\0" + source
  const hit = tokens.get(key)
  if (hit) return hit
  const highlighter = ready.get(lang)
  if (!highlighter) {
    void prepareDiffLanguage(lang)
    return
  }
  try {
    const { tokens: lines } = highlighter.codeToTokens(source, {
      lang,
      theme: "github-" + mode + "-default",
    })
    const result: TerminalSpan[][] = lines.map((line) =>
      line.map((token) => ({
        text: token.content,
        style: "plain",
        color: token.color,
      }))
    )
    if (result.map((row) => row.map((token) => token.text).join("")).join("\n") !== source) return
    tokens.set(key, result)
    return result
  } catch {
    return
  }
}
