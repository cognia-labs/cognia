"use client"

/**
 * In-app find. Walks the visible content region (`[data-find-scope]` → `main` →
 * `body`) for case-insensitive matches of the query, exposes a match count +
 * 1-based active index, and cycles through matches. Matches are painted through
 * the CSS Custom Highlight API where there is one; the active match is always
 * scrolled into view, so navigation works without it too.
 *
 * The page keeps changing under an open bar: a reply streams, a list mounts
 * rows, a code block redraws the lines on screen. The matches are collected
 * again then, and the reader stays on the one they were on.
 */

import { useCallback, useEffect, useMemo, useState } from "react"

import { revealInBoxes } from "@/lib/ui/reveal-range"
import { createTextHighlighter } from "@/lib/ui/text-highlight"

const highlighter = createTextHighlighter("cognia-find")

/** The find bar's own chrome: neither searched nor a reason to search again. */
const IGNORED = "[data-find-ignore]"

function findScopeRoot(): HTMLElement | null {
  if (typeof document === "undefined") return null
  return (
    document.querySelector<HTMLElement>("[data-find-scope]") ??
    document.querySelector<HTMLElement>("main") ??
    document.body
  )
}

/**
 * Collect one `Range` per case-insensitive occurrence of `query` inside `root`,
 * skipping script/style and any subtree marked `[data-find-ignore]`. Exported
 * for direct unit testing.
 */
export function collectMatchRanges(root: HTMLElement | null, query: string): Range[] {
  if (!root || query.length === 0) return []
  const needle = query.toLowerCase()
  const ranges: Range[] = []
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement
      if (!parent) return NodeFilter.FILTER_REJECT
      if (parent.closest(IGNORED)) return NodeFilter.FILTER_REJECT
      const tag = parent.tagName
      if (tag === "SCRIPT" || tag === "STYLE") return NodeFilter.FILTER_REJECT
      const text = node.textContent
      return text && text.trim().length > 0 ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT
    },
  })
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const hay = (node.textContent ?? "").toLowerCase()
    let from = hay.indexOf(needle)
    while (from !== -1) {
      const range = document.createRange()
      range.setStart(node, from)
      range.setEnd(node, from + needle.length)
      ranges.push(range)
      from = hay.indexOf(needle, from + needle.length)
    }
  }
  return ranges
}

interface Matches {
  ranges: readonly Range[]
  /** 1-based; 0 when there are none. */
  index: number
}

const NO_MATCHES: Matches = { ranges: [], index: 0 }

const samePlace = (left: Range, right: Range) =>
  left.startContainer === right.startContainer && left.startOffset === right.startOffset

/**
 * The reader's place in a newer result: the match they were on while its text
 * is still there, otherwise the one that took its number.
 */
function carryOver(previous: Matches, ranges: readonly Range[]): Matches {
  if (
    previous.ranges.length === ranges.length &&
    previous.ranges.every((range, at) => samePlace(range, ranges[at]!))
  ) {
    return previous
  }
  if (ranges.length === 0) return NO_MATCHES
  const active = previous.ranges[previous.index - 1]
  const kept = active ? ranges.findIndex((range) => samePlace(range, active)) : -1
  return {
    ranges,
    index: kept === -1 ? Math.min(Math.max(previous.index, 1), ranges.length) : kept + 1,
  }
}

function reveal(match: Range | undefined): void {
  try {
    match?.startContainer.parentElement?.scrollIntoView?.({ block: "center" })
  } catch {
    // scrollIntoView is a no-op in some environments — ignore.
  }
  if (match) revealInBoxes(match, document.documentElement)
}

export interface UseFindInPageResult {
  query: string
  setQuery: (q: string) => void
  matchCount: number
  /** 1-based index of the active match, or 0 when there are none. */
  activeIndex: number
  next: () => void
  prev: () => void
}

export function useFindInPage(active: boolean): UseFindInPageResult {
  const [query, setQuery] = useState("")
  const [matches, setMatches] = useState<Matches>(NO_MATCHES)
  const matchCount = matches.ranges.length

  // Ranges derive from the live DOM, so they must be read in an effect.
  useEffect(() => {
    const ranges = active ? collectMatchRanges(findScopeRoot(), query) : []
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setMatches(ranges.length > 0 ? { ranges, index: 1 } : NO_MATCHES)
    reveal(ranges[0])
    if (!active || query.length === 0) return

    let frame = 0
    const observer = new MutationObserver((records) => {
      const changed = records.some(({ target }) => {
        const element = target instanceof Element ? target : target.parentElement
        return !element?.closest(IGNORED)
      })
      if (!changed || frame) return
      frame = requestAnimationFrame(() => {
        frame = 0
        setMatches((previous) => carryOver(previous, collectMatchRanges(findScopeRoot(), query)))
      })
    })
    observer.observe(document.body, { childList: true, characterData: true, subtree: true })
    return () => {
      observer.disconnect()
      cancelAnimationFrame(frame)
    }
  }, [active, query])

  useEffect(() => {
    const at = matches.index - 1
    highlighter.paint(
      matches.ranges[at] ?? null,
      matches.ranges.filter((_, other) => other !== at)
    )
  }, [matches])
  useEffect(() => highlighter.clear, [])

  const step = useCallback(
    (delta: 1 | -1) => {
      const total = matches.ranges.length
      if (total === 0) return
      const index = ((matches.index - 1 + delta + total) % total) + 1
      setMatches({ ranges: matches.ranges, index })
      reveal(matches.ranges[index - 1])
    },
    [matches]
  )
  const next = useCallback(() => step(1), [step])
  const prev = useCallback(() => step(-1), [step])

  return useMemo(
    () => ({ query, setQuery, matchCount, activeIndex: matches.index, next, prev }),
    [query, matchCount, matches.index, next, prev]
  )
}
