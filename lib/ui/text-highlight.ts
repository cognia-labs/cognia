/**
 * Paints stretches of text without touching the DOM that holds them, through
 * the CSS Custom Highlight API (Chromium, and WebKit from Safari 17.2). Where
 * it is missing, painting does nothing and the caller's own marker has to do.
 *
 * The `::highlight()` rules are injected rather than kept in `globals.css`: the
 * build-time CSS parser rejects the pseudo-element and drops the rule, while
 * the browser's own parser accepts it.
 */

interface HighlightLike {
  add(range: AbstractRange): unknown
}
interface HighlightRegistry {
  set(name: string, highlight: HighlightLike): void
  delete(name: string): void
}

/** Feature detection without leaning on lib.dom, which types it as always there. */
function highlightApi(): { registry: HighlightRegistry; create: () => HighlightLike } | null {
  const scope = globalThis as unknown as {
    CSS?: { highlights?: HighlightRegistry }
    Highlight?: new () => HighlightLike
  }
  const registry = scope.CSS?.highlights
  const Highlight = scope.Highlight
  return registry && typeof Highlight === "function"
    ? { registry, create: () => new Highlight() }
    : null
}

export interface TextHighlighter {
  /** Replace what is painted: `active` strongly, `others` lightly. */
  paint: (active: AbstractRange | null, others: readonly AbstractRange[]) => void
  clear: () => void
}

/** A highlighter that owns `name` and `name-active` in the document's registry. */
export function createTextHighlighter(name: string): TextHighlighter {
  const activeName = `${name}-active`
  const styleId = `${name}-highlight-styles`

  const ensureStyles = () => {
    if (document.getElementById(styleId)) return
    const style = document.createElement("style")
    style.id = styleId
    style.textContent = `
::highlight(${name}) {
  background-color: color-mix(in oklch, var(--primary) 25%, transparent);
  color: inherit;
}
::highlight(${activeName}) {
  background-color: var(--primary);
  color: var(--primary-foreground);
}`
    document.head.appendChild(style)
  }

  const clear = () => {
    const api = highlightApi()
    api?.registry.delete(name)
    api?.registry.delete(activeName)
  }

  return {
    clear,
    paint(active, others) {
      const api = highlightApi()
      if (!api) return
      clear()
      // Ranges are added one by one: a spread of thousands of them overflows
      // the argument list of the constructor.
      const put = (key: string, ranges: readonly AbstractRange[]) => {
        if (ranges.length === 0) return
        const highlight = api.create()
        for (const range of ranges) highlight.add(range)
        api.registry.set(key, highlight)
      }
      ensureStyles()
      put(name, others)
      put(activeName, active ? [active] : [])
    },
  }
}
