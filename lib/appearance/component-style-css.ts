// Turns the changed components into a stylesheet. See the registry for how a
// rule reaches a component without beating the component's callers.

import type {
  ComponentBorder,
  ComponentElevation,
  ComponentFill,
  ComponentMotion,
  ComponentPadding,
  ComponentScrim,
  ComponentStyleOverride,
  ComponentStyles,
  ComponentTonality,
} from "@cognia/plugin-contract/types/appearance/index"
import { COMPONENT_STYLE_REGISTRY, type ComponentStyleEntry } from "./component-style-registry"
import { normalizeComponentStyles } from "./component-styles"

/** The palette's own colours: a fill rule changes `--popover` itself on the element. */
export const COMPONENT_FILL: Record<ComponentFill, string> = {
  page: "var(--theme-background)",
  card: "var(--theme-card)",
  muted: "var(--theme-muted)",
  sidebar: "var(--theme-sidebar)",
  tint: "color-mix(in oklab,var(--theme-primary) 10%,var(--theme-card))",
}

const LINE: Record<ComponentBorder, string> = {
  none: "transparent",
  thin: "var(--border)",
  strong: "color-mix(in oklab,var(--theme-foreground) 34%,transparent)",
  accent: "var(--theme-primary)",
}

const NO_SHADOW = "0 0 #0000"
const SHADOW: Record<Exclude<ComponentElevation, "default">, string> = {
  "0": NO_SHADOW,
  "1": "0 1px 3px oklch(0 0 0 / 0.1)",
  "2": "0 6px 16px -4px oklch(0 0 0 / 0.16),0 2px 5px -2px oklch(0 0 0 / 0.1)",
  "3": "0 18px 44px -8px oklch(0 0 0 / 0.3),0 6px 14px -6px oklch(0 0 0 / 0.16)",
}

/** × the padding the component comes with. */
const PAD: Record<ComponentPadding, string> = { tight: "0.7", loose: "1.35" }
/** × the spacing unit, which carries a control's height, padding and gaps together. */
const SIZE: Record<ComponentPadding, string> = { tight: "0.875", loose: "1.125" }

const still =
  "--tw-enter-scale:1;--tw-exit-scale:1;--tw-enter-translate-x:0;--tw-exit-translate-x:0;"
const MOTION: Record<ComponentMotion, string> = {
  fade: `${still}--tw-enter-translate-y:0;--tw-exit-translate-y:0`,
  rise: `${still}--tw-enter-translate-y:0.875rem;--tw-exit-translate-y:0.375rem`,
  none: "animation:none",
}

const scrim = (alpha: string, blur = "none") =>
  `background-color:${alpha === "0" ? "transparent" : `oklch(0 0 0 / ${alpha})`};-webkit-backdrop-filter:${blur};backdrop-filter:${blur}`
const SCRIM: Record<ComponentScrim, string> = {
  none: scrim("0"),
  light: scrim("0.16"),
  dark: scrim("0.7"),
  blur: scrim("0.18", "blur(4px)"),
}

const BLUR_OF_TONALITY = { translucent: "subtle", glass: "regular", frosted: "strong" } as const

/**
 * Beats rules that carry more attributes than a component has: the wallpaper's
 * own scrims, and the setting that hides the line around a chat block.
 */
const ABOVE = "body:not(#_)"

const is = (selectors: readonly string[]) => `:is(${selectors.join(",")})`

const rootOf = (entry: ComponentStyleEntry) =>
  is([...entry.selectors, `[data-component-sample="${entry.key}"]`])

const partOf = (entry: ComponentStyleEntry, name: string) =>
  is([...(entry.parts?.[name] ?? []), `[data-sample-part="${entry.key}.${name}"]`])

const mixed = (entry: ComponentStyleEntry, amount: string, blur: string) =>
  `background-color:color-mix(in oklch,var(--cs-fill,var(${entry.baseVar})) var(--surface-tonality-${amount}),transparent);` +
  `-webkit-backdrop-filter:blur(var(--surface-blur-${blur}));backdrop-filter:blur(var(--surface-blur-${blur}))`

function tonalityRule(entry: ComponentStyleEntry, tonality: ComponentTonality): string {
  if (tonality === "solid") {
    return `background-color:var(--cs-fill,var(${entry.baseVar}));-webkit-backdrop-filter:none;backdrop-filter:none`
  }
  const tier = tonality as keyof typeof BLUR_OF_TONALITY
  return mixed(entry, tier, BLUR_OF_TONALITY[tier])
}

/** Where a wallpaper is really behind the component, as globals.css §2 and §3 have it. */
function overWallpaper(entry: ComponentStyleEntry): string {
  const root = rootOf(entry)
  const on = (scope: string) => `body[data-bg-enabled="true"][data-bg-scope="${scope}"]`
  if (entry.placement === "portaled") return `${on("all")} ${root},${on("global")} ${root}`
  return [
    ...["chat", "canvas", "sidebar"].map(
      (scope) => `${on(scope)} [data-bg-target="${scope}"] ${root}`
    ),
    `${on("all")} [data-bg-target] ${root}`,
    `${on("global")} [data-bg-target]:not([data-bg-target="sidebar"]) ${root}:not([data-bg-target="sidebar"] *)`,
  ].join(",")
}

function shadowRules(entry: ComponentStyleEntry, override: ComponentStyleOverride): string[] {
  const { shadow } = entry
  const { border } = override
  const elevation = override.elevation as keyof typeof SHADOW | undefined
  const drop = elevation && SHADOW[elevation]
  if (shadow?.kind === "overlay") {
    if (!drop && !border) return []
    // A chosen border takes the place of the hairline that comes with the shadow.
    const ring = border ? NO_SHADOW : "var(--overlay-ring)"
    return [
      `--overlay-shadow:${ring},${drop ?? "var(--overlay-drop)"}`,
      // Read by the rule that flattens every shadow under a shadowless style.
      ...(drop ? [`--cs-shadow:${ring},${drop}`] : []),
    ]
  }
  if (!shadow || !drop) return []
  return [
    `--cs-shadow:${drop}`,
    ...(shadow.kind === "direct"
      ? [`box-shadow:${drop}`]
      : (shadow.tokens ?? []).map((token) => `${token}:${drop}`)),
  ]
}

/** What goes on the component itself. */
function rootDeclarations(entry: ComponentStyleEntry, override: ComponentStyleOverride): string[] {
  const declarations: string[] = []
  const { fill, border } = override
  if (fill) {
    const color = COMPONENT_FILL[fill]
    declarations.push(`--cs-fill:${color}`)
    for (const token of entry.fillTokens ?? []) declarations.push(`${token}:${color}`)
    if (entry.paintsFill) declarations.push(`background-color:${color}`)
    if (entry.hasRows) {
      declarations.push(
        "--accent:var(--control-fill-hover)",
        "--sidebar-accent:var(--control-fill-hover)"
      )
    }
  }
  if (border) {
    const line = LINE[border]
    if (entry.border === "hook") declarations.push(`${entry.hooks?.line ?? "--cs-line"}:${line}`)
    if (entry.border === "side") declarations.push(`border:0 solid ${line}`)
  }
  declarations.push(...shadowRules(entry, override))
  if (override.motion) declarations.push(MOTION[override.motion])
  return declarations
}

/** Sheets and side panels draw their line on the edge that faces the page. */
const FACING_EDGE = { right: "left", left: "right", top: "bottom", bottom: "top" } as const

function entryRules(
  entry: ComponentStyleEntry,
  override: ComponentStyleOverride
): { resets: string[]; rules: string[] } {
  const body = `body ${rootOf(entry)}`
  const within = (name: string) => (name === "&" ? body : `${body} ${partOf(entry, name)}`)
  const resets: string[] = []
  const rules: string[] = []
  const add = (selector: string, declarations: readonly string[]) => {
    if (declarations.length > 0) rules.push(`${selector}{${declarations.join(";")}}`)
  }

  add(body, rootDeclarations(entry, override))
  if (override.border && (entry.border === "color" || entry.border === "box")) {
    const line = LINE[override.border]
    const box = override.border === "none" ? "border:0" : `border:1px solid ${line}`
    add(`${ABOVE} ${rootOf(entry)}`, [entry.border === "box" ? box : `border-color:${line}`])
  }
  if (entry.border === "side" && override.border && override.border !== "none") {
    for (const [side, edge] of Object.entries(FACING_EDGE)) {
      add(`${body}[data-side="${side}"]`, [`border-${edge}-width:1px`])
    }
  }

  if (override.radiusScale !== undefined) {
    for (const [name, ratio] of Object.entries(entry.radiusParts ?? { "&": 1 })) {
      const scale = Math.round(override.radiusScale * ratio * 1000) / 1000
      add(within(name), [`${entry.hooks?.radius ?? "--cs-radius"}:calc(var(--radius) * ${scale})`])
    }
  }

  if (override.padding) {
    const sized = ["&", ...(entry.sizeParts ?? [])].map(within)
    if (entry.group === "controls") {
      // What is inside a control keeps its own size.
      resets.push(`${sized.map((selector) => `${selector}>*`).join(",")}{--spacing:0.25rem}`)
      add(sized.join(","), [`--spacing:calc(0.25rem * ${SIZE[override.padding]})`])
    } else {
      const padded = ["&", ...(entry.paddingParts ?? [])].map(within)
      add(padded.join(","), [`--cs-pad:${PAD[override.padding]}`])
    }
  }

  if (override.scrim) {
    add(`${ABOVE} ${partOf(entry, "overlay")}`, [SCRIM[override.scrim]])
  }

  for (const choice of entry.choices ?? []) {
    const css = choice.options.find(({ id }) => id === override.choices?.[choice.id])?.css
    if (!css) continue
    rules.push(css.replaceAll("&", body).replace(/@([a-zA-Z]+)/g, (_, name) => partOf(entry, name)))
  }

  if (override.tonality) {
    add(overWallpaper(entry), [tonalityRule(entry, override.tonality)])
  }
  return { resets, rules }
}

/** The stylesheet for the changed components, or `""` when none is changed. */
export function resolveComponentStyleCss(styles: ComponentStyles | undefined): string {
  const changed = normalizeComponentStyles(styles)
  const resets: string[] = []
  const rules: string[] = []
  for (const entry of COMPONENT_STYLE_REGISTRY) {
    const override = changed[entry.key]
    if (!override) continue
    const css = entryRules(entry, override)
    resets.push(...css.resets)
    rules.push(...css.rules)
  }
  // Resets first: one control inside another is sized by its own rule.
  return [...resets, ...rules].join("\n")
}

/**
 * The components as they sit over a wallpaper, for previews that bring their own
 * picture (`[data-component-stage="wallpaper"]`) while the app may have none.
 */
export function resolveWallpaperStageCss(styles: ComponentStyles | undefined): string {
  const changed = normalizeComponentStyles(styles)
  return COMPONENT_STYLE_REGISTRY.flatMap((entry) => {
    const tonality = changed[entry.key]?.tonality
    const resting = entry.restingTonality
    const declaration = tonality
      ? tonalityRule(entry, tonality)
      : resting && mixed(entry, resting.amount, resting.blur)
    return declaration
      ? [`[data-component-stage="wallpaper"] ${rootOf(entry)}{${declaration}}`]
      : []
  }).join("\n")
}
