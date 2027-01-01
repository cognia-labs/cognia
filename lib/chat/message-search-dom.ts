/**
 * Where an occurrence found in a message's text is on the page.
 *
 * The search reads the message's source (`messageSearchText`), the page shows
 * it rendered: Markdown marks and link targets are gone, a highlighted line of
 * code is a dozen spans, a reply's tool cards sit between its paragraphs, and
 * sections far from the viewport are not rendered at all. So the two texts do
 * not count the same occurrences. An occurrence is recognised by what is
 * written around it instead.
 */

import { findOccurrences, foldCase, type MessageSearchHit } from "@/lib/chat/message-search"

/** Elements that continue the line they are in. Anything else starts a new one. */
const INLINE = new Set(
  "A ABBR B BDI BDO BUTTON CITE CODE DEL DFN EM FONT I INS KBD LABEL MARK Q S SAMP SMALL SPAN STRONG SUB SUP TIME U VAR WBR".split(
    " "
  )
)
const SKIPPED = "script,style,.sr-only,[hidden]"

/** Letters and digits to compare on each side of an occurrence. */
const CONTEXT = 32
/** As many in a row as tell one place in a message from another. */
const ENOUGH_CONTEXT = 8
/** How many of a message's other occurrences are painted: the ones around the hit. */
const MAX_OTHERS = 500

/** A stretch of the text that one text node holds unbroken. */
interface Run {
  at: number
  node: Text
  from: number
}

export interface RenderedText {
  /** Folded, whitespace collapsed: comparable with `messageSearchText`. */
  text: string
  runs: readonly Run[]
}

const isCodeLine = (element: Element) =>
  element.parentElement?.tagName === "CODE" && element.closest("pre") !== null

/** The text shown inside `root`, and which node each part of it is in. */
export function readRenderedText(root: HTMLElement): RenderedText {
  const runs: Run[] = []
  let text = ""
  let gap = false
  const walk = (parent: Node) => {
    for (let node = parent.firstChild; node; node = node.nextSibling) {
      if (node instanceof Text) {
        // Everything between two places where whitespace would collapse.
        let end = 0
        for (const match of node.data.matchAll(/\S+(?: \S+)*/g)) {
          if (match.index > end) gap = true
          if (gap && text) text += " "
          gap = false
          runs.push({ at: text.length, node, from: match.index })
          text += match[0]
          end = match.index + match[0].length
        }
        if (end < node.data.length) gap = true
      } else if (node instanceof Element && !node.matches(SKIPPED)) {
        const breaks = !INLINE.has(node.tagName) || isCodeLine(node)
        if (breaks) gap = true
        walk(node)
        if (breaks) gap = true
      }
    }
  }
  walk(root)
  return { text: foldCase(text), runs }
}

function placeIn({ runs }: RenderedText, offset: number): { node: Text; offset: number } {
  let low = 0
  let high = runs.length - 1
  while (low < high) {
    const middle = (low + high + 1) >> 1
    if (runs[middle]!.at <= offset) low = middle
    else high = middle - 1
  }
  const run = runs[low]!
  return { node: run.node, offset: run.from + offset - run.at }
}

/** The ends of `length` characters from `offset`, as a range takes them. */
function boundsAt(rendered: RenderedText, offset: number, length: number) {
  const start = placeIn(rendered, offset)
  const last = placeIn(rendered, offset + length - 1)
  return {
    startContainer: start.node,
    startOffset: start.offset,
    endContainer: last.node,
    endOffset: last.offset + 1,
  }
}

const isLetter = (unit: string) => /[\p{L}\p{N}]/u.test(unit)

/**
 * How many letters read the same in both texts going `step` from the two
 * places, skipping everything else: that is where the marks are that only the
 * source has. `all` when everything the source has on that side was there, which
 * near its start or end is few letters.
 */
function sharedContext(
  source: string,
  sourceAt: number,
  rendered: string,
  renderedAt: number,
  step: 1 | -1
): { shared: number; all: boolean } {
  let shared = 0
  for (;;) {
    while (sourceAt >= 0 && sourceAt < source.length && !isLetter(source[sourceAt]!))
      sourceAt += step
    while (renderedAt >= 0 && renderedAt < rendered.length && !isLetter(rendered[renderedAt]!))
      renderedAt += step
    const sourceDone = sourceAt < 0 || sourceAt >= source.length
    const renderedDone = renderedAt < 0 || renderedAt >= rendered.length
    if (sourceDone || renderedDone)
      return { shared, all: sourceDone && (renderedDone || shared > 0) }
    if (shared === CONTEXT || source[sourceAt] !== rendered[renderedAt])
      return { shared, all: false }
    shared++
    sourceAt += step
    renderedAt += step
  }
}

/**
 * Which of `places` in the rendered text is `hit`, or -1 when it is not there.
 * Equal surroundings (the same line twice) are told apart by their order.
 */
export function matchOccurrence(
  rendered: string,
  places: readonly number[],
  source: string,
  hit: Pick<MessageSearchHit, "needle" | "offset" | "ordinal">
): number {
  const { needle, offset, ordinal } = hit
  let best = -1
  let bestScore = -1
  places.forEach((place, at) => {
    const before = sharedContext(source, offset - 1, rendered, place - 1, -1)
    const after = sharedContext(source, offset + needle.length, rendered, place + needle.length, 1)
    const known = [before, after].some((side) => side.all || side.shared >= ENOUGH_CONTEXT)
    if (!known) return
    const score = before.shared + after.shared
    const nearer = Math.abs(at - ordinal) < Math.abs(best - ordinal)
    if (score > bestScore || (score === bestScore && nearer)) {
      best = at
      bestScore = score
    }
  })
  if (best !== -1) return best
  // Nothing around it reads the same, but every occurrence is accounted for.
  return places.length === findOccurrences(source, needle).length ? ordinal : -1
}

export interface RenderedMatches {
  /** The hit itself. Live, so it can be measured; null while it is not rendered. */
  active: Range | null
  /** The needle's other occurrences in the same message. */
  others: StaticRange[]
}

/** Find `hit` and the needle's other occurrences inside a message's row. */
export function findRenderedMatches(
  row: HTMLElement,
  hit: MessageSearchHit,
  source: string
): RenderedMatches {
  const content = row.querySelector<HTMLElement>('[data-slot="ai-message-content"]') ?? row
  const rendered = readRenderedText(content)
  const probe = document.createRange()
  // A code block holds one copy per theme, and the other one is not displayed.
  const shown = new Map<Text, boolean>()
  const isShown = (place: number) => {
    const { node } = placeIn(rendered, place)
    let answer = shown.get(node)
    if (answer === undefined) {
      probe.selectNodeContents(node)
      answer = probe.getClientRects().length > 0
      shown.set(node, answer)
    }
    return answer
  }
  const places = findOccurrences(rendered.text, hit.needle).filter(isShown)
  const at = matchOccurrence(rendered.text, places, source, hit)

  let active: Range | null = null
  if (at !== -1) {
    const bounds = boundsAt(rendered, places[at]!, hit.needle.length)
    active = document.createRange()
    active.setStart(bounds.startContainer, bounds.startOffset)
    active.setEnd(bounds.endContainer, bounds.endOffset)
  }
  const first = Math.max(0, at - MAX_OTHERS / 2)
  const others = places
    .slice(first, first + MAX_OTHERS)
    .filter((place) => place !== places[at])
    .map((place) => new StaticRange(boundsAt(rendered, place, hit.needle.length)))
  return { active, others }
}
