/**
 * DOM builders and the reusable widgets of the Journey Playground workbench.
 *
 * Every string reaches the page as a text node or an attribute value, never as
 * parsed HTML: report titles, error messages and step names come from CI
 * artifacts and must render literally. Sizes that depend on data are set
 * through the CSSOM (`node.style.*`) or SVG attributes, which the page's
 * `style-src 'self'` policy allows.
 */

import { Icon, svg } from "./icons.mjs"
import { formatTimestamp, relativeTime } from "./model.mjs"

function appendChildren(node, children) {
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false || child === "") continue
    node.append(child instanceof Node ? child : String(child))
  }
}

/**
 * `h("a", { href, className, onClick }, ...children)`. `null`, `undefined` and
 * `false` attributes are omitted and `true` renders as a boolean attribute;
 * ARIA states therefore take the strings "true" / "false".
 */
export function h(tag, attrs, ...children) {
  const node = document.createElement(tag)
  for (const [name, value] of Object.entries(attrs ?? {})) {
    if (value === null || value === undefined || value === false) continue
    if (name === "className") node.className = value
    else if (name.startsWith("on") && typeof value === "function") {
      node.addEventListener(name.slice(2).toLowerCase(), value)
    } else node.setAttribute(name, value === true ? "" : String(value))
  }
  appendChildren(node, children)
  return node
}

export const reducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches

// ── Status ───────────────────────────────────────────────────────────────────

export function Chip(label, tone = "neutral") {
  return h("span", { className: `chip tone-${tone}` }, label)
}

/** A status as a pill with its dot: `● Flaky`. */
export function StatusBadge(status) {
  return h(
    "span",
    { className: `badge tone-${status.tone}` },
    h("span", { className: `dot tone-${status.tone}`, "aria-hidden": "true" }),
    status.label
  )
}

export function StatusDot(tone, label) {
  return h("span", {
    className: `dot tone-${tone}`,
    role: "img",
    "aria-label": label,
    title: label,
  })
}

/**
 * A lane marker: filled when the lane ran (tone = outcome), hollow when its
 * evidence is mapped but has not run, dashed for a known gap, faint when absent.
 */
export function Pip({ text = "", tone = "neutral", state = "ran", label }) {
  return h(
    "span",
    { className: `pip pip-${state} tone-${tone}`, role: "img", "aria-label": label, title: label },
    text
  )
}

/** A proportional bar of `{ value, tone }` segments. */
export function Meter(segments, label) {
  const total = segments.reduce((sum, seg) => sum + seg.value, 0)
  const meter = h("div", { className: "meter", role: "img", "aria-label": label, title: label })
  for (const seg of segments) {
    if (seg.value <= 0) continue
    const part = h("span", { className: `meter-part tone-${seg.tone}` })
    part.style.flexGrow = String(seg.value / Math.max(1, total))
    meter.append(part)
  }
  return meter
}

/** A bar `percent` wide, for step waterfalls. */
export function Bar(percent, tone = "neutral") {
  const fill = h("span", { className: `bar-fill tone-${tone}` })
  fill.style.width = `${percent}%`
  return h("span", { className: "bar", "aria-hidden": "true" }, fill)
}

/** A relative time with the exact UTC time on hover. */
export function Time(iso) {
  if (!iso) return h("span", { className: "muted" }, "never")
  return h("time", { datetime: iso, title: formatTimestamp(iso) }, relativeTime(iso))
}

/** The route drawn hollow: an empty state that still says "this is a journey map". */
function EmptyRoute() {
  return svg(
    "svg",
    { class: "empty-art", viewBox: "0 0 120 24", width: 120, height: 24, "aria-hidden": "true" },
    svg("path", { d: "M12 12h96", class: "empty-track" }),
    [12, 60, 108].map((cx) => svg("circle", { cx, cy: 12, r: 7, class: "empty-stop" }))
  )
}

export function Empty(text, ...actions) {
  return h("div", { className: "empty" }, EmptyRoute(), h("p", null, text), actions)
}

// ── Actions ──────────────────────────────────────────────────────────────────

/** An external link (with an external-link icon), or `null` when the URL is not plain http(s). */
export function SafeLink(url, text, className = null) {
  if (typeof url !== "string") return null
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null
    return h(
      "a",
      { href: parsed.href, target: "_blank", rel: "noopener noreferrer", className },
      text,
      Icon("external", { size: 13, className: "icon-trail" })
    )
  } catch {
    return null
  }
}

export function Button({
  label,
  icon = null,
  onClick,
  pressed = null,
  title = null,
  ariaLabel = null,
  className = "btn",
  focusKey = null,
}) {
  return h(
    "button",
    {
      type: "button",
      className,
      title,
      "aria-label": ariaLabel,
      "aria-pressed": pressed === null ? null : String(pressed),
      "data-focus-key": focusKey,
      onClick,
    },
    icon ? Icon(icon) : null,
    label === null ? null : h("span", { className: "btn-label" }, label)
  )
}

/**
 * Copies `text` (a string, or a function read at click time). Without
 * clipboard access it selects `fallbackNode` so the reader can copy by hand.
 */
export function CopyButton({
  text,
  label = "Copy",
  what = null,
  fallbackNode = null,
  icon = "copy",
}) {
  const name = h("span", { className: "btn-label" }, label)
  const button = h(
    "button",
    { type: "button", className: "btn btn-quiet", "aria-label": `${label} ${what ?? ""}`.trim() },
    Icon(icon),
    name
  )
  let timer = null
  const flash = (message) => {
    name.textContent = message
    button.classList.add("is-done")
    clearTimeout(timer)
    timer = setTimeout(() => {
      name.textContent = label
      button.classList.remove("is-done")
    }, 1500)
  }
  button.addEventListener("click", async () => {
    const value = typeof text === "function" ? text() : text
    try {
      await navigator.clipboard.writeText(value)
      flash("Copied")
    } catch {
      if (!fallbackNode) {
        flash("Copy failed")
        return
      }
      const range = document.createRange()
      range.selectNodeContents(fallbackNode)
      window.getSelection()?.removeAllRanges()
      window.getSelection()?.addRange(range)
      flash("Selected")
    }
  })
  return button
}

/** A shell command with its copy button, optionally labelled. */
export function CommandRow(command, label = null) {
  const code = h("code", null, command)
  return h(
    "div",
    { className: "cmd" },
    label ? h("span", { className: "cmd-label" }, label) : null,
    h(
      "span",
      { className: "cmd-line" },
      h("span", { className: "cmd-prompt", "aria-hidden": "true" }, "$"),
      code
    ),
    CopyButton({ text: command, what: command, fallbackNode: code })
  )
}

/** An error message with a copy button; the text is pre-wrapped, never parsed. */
export function ErrorBox(text) {
  const pre = h("pre", null, text)
  return h(
    "div",
    { className: "error-box" },
    Icon("alert", { className: "error-icon" }),
    pre,
    CopyButton({ text, label: "Copy", what: "error", fallbackNode: pre })
  )
}

/**
 * Single-choice button group. Each button carries `data-focus-key` so a
 * re-render can hand keyboard focus back to the same choice. Items may carry
 * an `icon`, a `tone` (status dot) and a `count`.
 */
export function Segmented({ label, items, active, focusKey, onSelect, className = "segmented" }) {
  return h(
    "div",
    { className, role: "group", "aria-label": label },
    items.map((item) =>
      h(
        "button",
        {
          type: "button",
          className: "segment",
          "aria-pressed": String(item.key === active),
          "data-focus-key": `${focusKey}:${item.key}`,
          onClick: () => {
            if (item.key !== active) onSelect(item.key)
          },
        },
        item.icon ? Icon(item.icon) : null,
        item.tone ? h("span", { className: `dot tone-${item.tone}`, "aria-hidden": "true" }) : null,
        h("span", null, item.label),
        item.count === undefined ? null : h("span", { className: "count" }, String(item.count))
      )
    )
  )
}

/** A labelled `<select>`; `groups` is `[groupLabel, [{ value, label }]][]` or a flat option list. */
export function SelectField({
  id,
  label,
  value,
  options = null,
  groups = null,
  onChange,
  focusKey,
}) {
  const option = (o) => h("option", { value: o.value, selected: o.value === value }, o.label)
  return h(
    "div",
    { className: "field" },
    h("label", { for: id }, label),
    h(
      "select",
      { id, "data-focus-key": focusKey, onChange: (event) => onChange(event.target.value) },
      options
        ? options.map(option)
        : groups.map(([name, list]) => h("optgroup", { label: name }, list.map(option)))
    )
  )
}

// ── Layout ───────────────────────────────────────────────────────────────────

/** Definition list of `[term, value]` rows; falsy rows are skipped. */
export function Facts(rows, className = "facts") {
  return h(
    "dl",
    { className },
    rows
      .filter(Boolean)
      .map(([term, value]) =>
        h("div", { className: "fact" }, h("dt", null, term), h("dd", null, value))
      )
  )
}

/** `rows`: `{ cells, className?, id? }`. */
export function DataTable({ caption, columns, rows, className = "" }) {
  return h(
    "div",
    { className: `table-wrap ${className}`.trim() },
    h(
      "table",
      null,
      h("caption", { className: "sr-only" }, caption),
      h(
        "thead",
        null,
        h(
          "tr",
          null,
          columns.map((c) => h("th", { scope: "col", className: c.className }, c.label))
        )
      ),
      h(
        "tbody",
        null,
        rows.map((row) =>
          h(
            "tr",
            { className: row.className, id: row.id },
            row.cells.map((cell, i) => h("td", { className: columns[i].className }, cell))
          )
        )
      )
    )
  )
}

/** A titled part of a page. The page title is the h2; sections are h3. */
export function Section(
  { id, title, icon = null, description = null, actions = null },
  ...children
) {
  const headingId = `${id}-heading`
  return h(
    "section",
    { className: "section", id, "aria-labelledby": headingId },
    h(
      "div",
      { className: "section-head" },
      h(
        "div",
        { className: "section-title" },
        h("h3", { id: headingId }, icon ? Icon(icon, { size: 18 }) : null, title),
        description ? h("p", null, description) : null
      ),
      actions ? h("div", { className: "section-actions" }, actions) : null
    ),
    children
  )
}

const disclosureOpen = new Map()

/** `<details>` whose open state survives re-renders, keyed by `id`. */
export function Disclosure(
  { id, summary, defaultOpen = false, className = "disclosure" },
  ...children
) {
  const node = h(
    "details",
    { className, open: disclosureOpen.get(id) ?? defaultOpen },
    h("summary", null, summary),
    children
  )
  node.addEventListener("toggle", () => disclosureOpen.set(id, node.open))
  return node
}

let sectionObserver = null

/**
 * In-page navigation for the sections of a page: smooth-scrolls on click and
 * marks the section in view with `aria-current`. Call `watchSections(nav)`
 * once the sections are in the document.
 */
export function SectionNav(items, label = "Sections") {
  return h(
    "nav",
    { className: "section-nav", "aria-label": label },
    h(
      "ul",
      null,
      items.map(({ id, label: text, icon, badge }) =>
        h(
          "li",
          null,
          h(
            "a",
            {
              href: `#${id}`,
              "data-section": id,
              "data-focus-key": `section:${id}`,
              onClick: (event) => {
                event.preventDefault()
                document.getElementById(id)?.scrollIntoView({
                  behavior: reducedMotion() ? "auto" : "smooth",
                  block: "start",
                })
              },
            },
            icon ? Icon(icon) : null,
            text,
            badge === undefined || badge === null
              ? null
              : h("span", { className: "count" }, String(badge))
          )
        )
      )
    )
  )
}

export function watchSections(nav) {
  sectionObserver?.disconnect()
  sectionObserver = null
  if (!nav || typeof IntersectionObserver !== "function") return
  const links = new Map(
    [...nav.querySelectorAll("a[data-section]")].map((a) => [a.dataset.section, a])
  )
  const visible = new Set()
  sectionObserver = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) visible.add(entry.target.id)
        else visible.delete(entry.target.id)
      }
      const current = [...links.keys()].find((id) => visible.has(id))
      for (const [id, link] of links) link.setAttribute("aria-current", String(id === current))
    },
    { rootMargin: "-120px 0px -55% 0px" }
  )
  for (const id of links.keys()) {
    const section = document.getElementById(id)
    if (section) sectionObserver.observe(section)
  }
}

/** Sparkline from `sparkGeometry()` output, on a faint baseline. */
export function SparkBars({ bars, width, height }, label) {
  return svg(
    "svg",
    {
      class: "spark",
      viewBox: `0 -2 ${width} ${height + 4}`,
      width,
      height: height + 4,
      role: "img",
      "aria-label": label,
    },
    svg("line", { x1: 0, y1: height + 1, x2: width, y2: height + 1, class: "spark-base" }),
    bars.map((bar) =>
      svg(
        "rect",
        {
          x: bar.x,
          y: bar.y,
          width: bar.width,
          height: bar.height,
          rx: 2,
          class: `tone-${bar.tone}`,
        },
        svg("title", null, bar.label)
      )
    )
  )
}

// ── Feedback ─────────────────────────────────────────────────────────────────

let toastTimer = null

/** A short message in the page's toast region (`#toast`, a polite live region). */
export function showToast(message, tone = "neutral") {
  const region = document.getElementById("toast")
  if (!region) return
  region.replaceChildren(
    h(
      "p",
      { className: `toast tone-${tone}` },
      h("span", { className: `dot tone-${tone}`, "aria-hidden": "true" }),
      message
    )
  )
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => region.replaceChildren(), 5000)
}

/**
 * Re-render `fn` without losing keyboard focus: the focused control's
 * `data-focus-key` is looked up again after the DOM is rebuilt.
 */
export function preservingFocus(fn) {
  const key = document.activeElement?.getAttribute?.("data-focus-key")
  fn()
  if (!key) return
  const next = document.querySelector(`[data-focus-key="${CSS.escape(key)}"]`)
  if (next && next !== document.activeElement) next.focus({ preventScroll: true })
}
