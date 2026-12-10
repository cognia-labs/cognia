/**
 * The workbench's icon set and SVG builder. One drawing style throughout:
 * 24-unit grid, 1.6 stroke, round caps, no fills — so lanes, statuses and
 * actions read as one family. Icons are decorative unless given a `label`.
 */

const SVG_NS = "http://www.w3.org/2000/svg"

/** `svg("rect", { x, y }, ...children)`; attributes are set verbatim, text children become text nodes. */
export function svg(tag, attrs, ...children) {
  const node = document.createElementNS(SVG_NS, tag)
  for (const [name, value] of Object.entries(attrs ?? {})) node.setAttribute(name, String(value))
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue
    node.append(child instanceof Node ? child : String(child))
  }
  return node
}

const p = (d) => ["path", { d }]
const c = (cx, cy, r) => ["circle", { cx, cy, r }]
const r = (x, y, width, height, rx = 2) => ["rect", { x, y, width, height, rx }]

/** Shapes per icon, as `[tag, attrs]` pairs. */
const SHAPES = {
  route: [c(6, 19, 2.5), c(18, 5, 2.5), p("M8.5 19h8a3.5 3.5 0 0 0 0-7h-9a3.5 3.5 0 0 1 0-7h8")],
  grid: [r(3, 3, 7, 7, 1.5), r(14, 3, 7, 7, 1.5), r(3, 14, 7, 7, 1.5), r(14, 14, 7, 7, 1.5)],
  storybook: [
    p("M5 4.5A1.5 1.5 0 0 1 6.5 3H19v18H6.5A1.5 1.5 0 0 1 5 19.5z"),
    p("M5 17.5A1.5 1.5 0 0 1 6.5 16H19"),
    p("M15 3v6l-2-1.5L11 9V3"),
  ],
  browser: [r(3, 4, 18, 16), p("M3 9h18"), p("M6.5 6.5h.01"), p("M9 6.5h.01")],
  flask: [
    p("M9 3h6"),
    p("M10 3v6.5L4.6 18.4A1.7 1.7 0 0 0 6 21h12a1.7 1.7 0 0 0 1.4-2.6L14 9.5V3"),
    p("M7.5 15h9"),
  ],
  activity: [p("M3 12h4l3-8 4 16 3-8h4")],
  checks: [p("m3 7 2 2 4-4"), p("m3 17 2 2 4-4"), p("M13 7h8"), p("M13 17h8")],
  history: [p("M3 12a9 9 0 1 0 2.6-6.4L3 8"), p("M3 3v5h5"), p("M12 7.5V12l3 2")],
  terminal: [p("m5 17 5-5-5-5"), p("M12 19h7")],
  search: [c(11, 11, 6.5), p("m20 20-4.2-4.2")],
  copy: [
    r(9, 9, 12, 12),
    p("M5 15H4.5A1.5 1.5 0 0 1 3 13.5v-9A1.5 1.5 0 0 1 4.5 3h9A1.5 1.5 0 0 1 15 4.5V5"),
  ],
  link: [
    p("M10 13.5a4.5 4.5 0 0 0 6.4.4l3-3a4.5 4.5 0 0 0-6.4-6.4l-1.6 1.6"),
    p("M14 10.5a4.5 4.5 0 0 0-6.4-.4l-3 3a4.5 4.5 0 0 0 6.4 6.4l1.6-1.6"),
  ],
  external: [
    p("M14 4h6v6"),
    p("M10 14 20 4"),
    p("M19 14v4.5a1.5 1.5 0 0 1-1.5 1.5h-12A1.5 1.5 0 0 1 4 18.5v-12A1.5 1.5 0 0 1 5.5 5H10"),
  ],
  check: [p("M20 6 9 17l-5-5")],
  cross: [p("M18 6 6 18"), p("M6 6l12 12")],
  alert: [
    p("M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"),
    p("M12 9v4"),
    p("M12 17h.01"),
  ],
  dash: [p("M6 12h12")],
  sun: [
    c(12, 12, 4),
    p("M12 2.5v2"),
    p("M12 19.5v2"),
    p("m5.3 5.3 1.4 1.4"),
    p("m17.3 17.3 1.4 1.4"),
    p("M2.5 12h2"),
    p("M19.5 12h2"),
    p("m5.3 18.7 1.4-1.4"),
    p("m17.3 6.7 1.4-1.4"),
  ],
  moon: [p("M20 14.5A8 8 0 0 1 9.5 4 8 8 0 1 0 20 14.5z")],
  monitor: [r(2.5, 4, 19, 13), p("M8 21h8"), p("M12 17v4")],
  keyboard: [
    r(2.5, 6, 19, 12),
    p("M6.5 10h.01"),
    p("M10 10h.01"),
    p("M13.5 10h.01"),
    p("M17 10h.01"),
    p("M8 14h8"),
  ],
  compare: [p("m8 3-4 4 4 4"), p("M4 7h16"), p("m16 13 4 4-4 4"), p("M20 17H4")],
  commit: [c(12, 12, 3.5), p("M2.5 12h6"), p("M15.5 12h6")],
  clock: [c(12, 12, 9), p("M12 7v5l3 2")],
}

/**
 * An icon element. Decorative (`aria-hidden`) unless `label` is given, in
 * which case it is an image with that accessible name.
 */
export function Icon(name, { size = 16, label = null, className = "" } = {}) {
  const shapes = SHAPES[name] ?? SHAPES.dash
  return svg(
    "svg",
    {
      class: `icon ${className}`.trim(),
      viewBox: "0 0 24 24",
      width: size,
      height: size,
      fill: "none",
      stroke: "currentColor",
      "stroke-width": 1.6,
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
      ...(label
        ? { role: "img", "aria-label": label }
        : { "aria-hidden": "true", focusable: "false" }),
    },
    label ? svg("title", null, label) : null,
    shapes.map(([tag, attrs]) => svg(tag, attrs))
  )
}

/** The icon for an evidence lane key (`storybook`, `e2e`, `jest`). */
export const LANE_ICONS = { storybook: "storybook", e2e: "browser", jest: "flask" }

/** The icon for an execution source. */
export const SOURCE_ICONS = { "product-e2e": "browser", storybook: "storybook", jest: "flask" }

/** The icon for a status tone. */
export function toneIcon(tone) {
  return { ok: "check", err: "cross", warn: "alert", info: "clock" }[tone] ?? "dash"
}
