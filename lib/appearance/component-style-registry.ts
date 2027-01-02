// The components a user can change one by one: what each is called, which
// shared options (`axes`) and which options of its own (`choices`) it takes,
// and where it is in the DOM. Pure data. `component-style-css` turns a choice
// into rules, and Settings → Appearance → Components draws its page from the
// same list, so a new component is one entry here plus its name and sample.
//
// How a rule reaches a component without beating the component's callers:
// a rule mostly sets custom properties ON the component, and the component's
// own utilities read them (`rounded-md` reads `--cs-radius`, `border-cs-line`
// reads `--cs-line`, `shadow-(--overlay-shadow)` reads that token). A caller
// that asked for `p-0`, `rounded-none` or `border-primary` replaced the utility
// that reads the hook, so it keeps what it asked for. The hooks do not inherit;
// see "Component style hooks" in app/globals.css.

import type {
  ComponentStyleKey,
  ComponentStyleOverride,
} from "@cognia/plugin-contract/types/appearance/index"

/**
 * `inline` surfaces live inside a `[data-bg-target]` and sit over the wallpaper
 * when that target shows it. `portaled` ones hang off `body`, so only a
 * wallpaper behind the whole window is behind them (globals.css §2 and §3).
 */
export type ComponentPlacement = "inline" | "portaled"

export type ComponentStyleGroup = "controls" | "panels" | "overlays" | "dialogs" | "chat"

/** The options components share, named after the field of `ComponentStyleOverride` they set. */
export type ComponentAxis = Exclude<keyof ComponentStyleOverride, "choices">

export interface ComponentChoiceOption {
  id: string
  /**
   * Rules in which `&` is the component and `@name` one of its `parts`.
   * Absent on the option that is the component as it comes.
   */
  css?: string
}

export interface ComponentChoice {
  id: string
  options: readonly ComponentChoiceOption[]
  /** The option nothing is stored for. Defaults to the first. */
  resting?: string
}

export interface ComponentShadow {
  /** `overlay` shadows carry a hairline ring that a chosen border replaces. */
  kind: "overlay" | "token" | "direct"
  /** The shadow tokens the component's utilities read, for `kind: "token"`. */
  tokens?: readonly string[]
}

export interface ComponentStyleEntry {
  key: ComponentStyleKey
  group: ComponentStyleGroup
  /** What the component is in the DOM. */
  selectors: readonly string[]
  /** Pieces of it that need a rule of their own. */
  parts?: Readonly<Record<string, readonly string[]>>
  placement: ComponentPlacement
  axes: readonly ComponentAxis[]
  choices?: readonly ComponentChoice[]
  /**
   * Its corner radius when nothing is set, × `--radius`; `pill` follows that
   * token. Left out when it differs from place to place.
   */
  restingRadius?: number | "pill"
  /** Parts that round along, × the component's own radius. Without any, the component does. */
  radiusParts?: Readonly<Record<string, number>>
  /** The colour tokens that fill it. */
  fillTokens?: readonly string[]
  /** It has no token that fills it alone, so the rule paints it. */
  paintsFill?: boolean
  /** The fill a wallpaper shows through. */
  baseVar: string
  /** `hook` reads `--cs-line`, `color` already has a border, `box` and `side` have none. */
  border?: "hook" | "color" | "box" | "side"
  /** Where the component reads its line and radius from, when it is not the shared hooks. */
  hooks?: { line?: string; radius?: string }
  shadow?: ComponentShadow
  /** Parts whose padding follows too. */
  paddingParts?: readonly string[]
  /** On a control, parts that grow and shrink with it. */
  sizeParts?: readonly string[]
  /** Its rows light up with `--accent`, which a grey fill would swallow. */
  hasRows?: boolean
  /** How it sits over a wallpaper when nothing is set (the rules in globals.css). */
  restingTonality?: {
    amount: "translucent" | "glass" | "overlay" | "modal"
    blur: "subtle" | "regular" | "strong"
  }
}

const SURFACE_AXES = [
  "fill",
  "border",
  "elevation",
  "radiusScale",
  "padding",
  "tonality",
] as const satisfies readonly ComponentAxis[]
const OVERLAY_AXES = [...SURFACE_AXES, "motion"] as const
const DIALOG_AXES = [...OVERLAY_AXES, "scrim"] as const
const EDGE_PANEL_AXES = [...SURFACE_AXES, "scrim"] as const

const slots = (...names: string[]) => names.map((name) => `[data-slot="${name}"]`)

/** Soft and outlined looks of anything filled with the primary colour. */
const PRIMARY_INK = "color-mix(in oklab,var(--theme-primary) 78%,var(--theme-foreground))"

const WEIGHT: ComponentChoice = {
  id: "weight",
  resting: "medium",
  options: [
    { id: "regular", css: "&{--font-weight-medium:400}" },
    { id: "medium" },
    { id: "bold", css: "&{--font-weight-medium:650}" },
  ],
}

const ROW_HIGHLIGHT: ComponentChoice = {
  id: "highlight",
  options: [
    { id: "fill" },
    {
      id: "primary",
      css:
        "&{--accent:var(--theme-primary);--accent-foreground:var(--theme-primary-foreground)}" +
        "& @row[data-highlighted]:not([data-variant=destructive]) :is(svg,[data-slot$=shortcut]){color:inherit}",
    },
  ],
}

const OVERLAY_SHADOW: ComponentShadow = { kind: "overlay" }
const OVERLAY_TONALITY = { amount: "overlay", blur: "regular" } as const
const DIALOG_TONALITY = { amount: "modal", blur: "strong" } as const
const ANSWER_TABLE = '[data-rich-block="table"]'

/** The ink of a block, under the name utilities read and the one prose reads. */
const ink = (colors: Readonly<Record<string, string>>) =>
  Object.entries(colors)
    .flatMap(([name, value]) => [`--${name}:${value}`, `--color-${name}:${value}`])
    .join(";")
const INK_ON_PRIMARY = ink({
  foreground: "var(--theme-primary-foreground)",
  link: "var(--theme-primary-foreground)",
  "muted-foreground": "color-mix(in oklab,var(--theme-primary-foreground) 74%,transparent)",
  muted: "color-mix(in oklab,var(--theme-primary-foreground) 16%,transparent)",
})
const INK_ON_PAGE = ink({
  foreground: "var(--theme-foreground)",
  link: "var(--theme-link)",
  "muted-foreground": "var(--theme-muted-foreground)",
  muted: "var(--theme-muted)",
})

const INLINE_TONALITY = { amount: "translucent", blur: "subtle" } as const

/** A badge's text on no fill: the colour its fill had. */
const BADGE_INK =
  "--primary-foreground:var(--theme-primary);--secondary-foreground:var(--theme-muted-foreground);" +
  "--success-foreground:var(--success-ink);--warning-foreground:var(--warning-ink);--color-white:var(--destructive);"

/** A dialog whose whole content is a command list is the command palette, not a dialog. */
const COMMAND_DIALOG = '[data-slot="dialog-content"]:has(>[data-slot="command"])'

export const COMPONENT_STYLE_REGISTRY: readonly ComponentStyleEntry[] = [
  // ── Controls ──────────────────────────────────────────────────────────────
  // Found by a class: a trigger wrapped around one (`asChild`) replaces its
  // `data-slot`, and a link dressed as a button never had one.
  {
    key: "button",
    group: "controls",
    selectors: [".cs-button"],
    placement: "inline",
    axes: ["radiusScale", "padding"],
    restingRadius: 0.8,
    baseVar: "--primary",
    choices: [
      {
        id: "main",
        options: [
          { id: "solid" },
          {
            id: "soft",
            css:
              `&.cs-button-default{--primary:color-mix(in oklab,var(--theme-primary) 10%,var(--theme-background));--primary-foreground:${PRIMARY_INK}}` +
              "&.cs-button-default:hover{--primary:color-mix(in oklab,var(--theme-primary) 18%,var(--theme-background))}",
          },
          {
            id: "line",
            css:
              `&.cs-button-default{--primary:transparent;--primary-foreground:${PRIMARY_INK};border:1px solid color-mix(in oklab,var(--theme-primary) 55%,transparent)}` +
              "&.cs-button-default:hover{--primary:color-mix(in oklab,var(--theme-primary) 9%,transparent)}",
          },
        ],
      },
      {
        id: "quiet",
        options: [
          { id: "fill" },
          {
            id: "line",
            css:
              "&.cs-button-outline{--control-bg:transparent;--control-fill:transparent;--cs-line:var(--input)}" +
              "&.cs-button-secondary{--secondary:transparent;border:1px solid var(--input)}" +
              "&.cs-button-secondary:hover{--secondary:var(--control-fill-hover)}",
          },
          {
            id: "bare",
            css:
              "&.cs-button-outline{--control-bg:transparent;--control-fill:transparent}" +
              "&.cs-button-secondary{--secondary:transparent}" +
              "&.cs-button-secondary:hover{--secondary:var(--control-fill-hover)}",
          },
        ],
      },
      WEIGHT,
    ],
  },
  {
    key: "input",
    group: "controls",
    // The field inside an input group is the group's, and has no look of its own.
    selectors: ['.cs-field:not([data-slot="input-group-control"])'],
    parts: { inner: slots("input-group-control") },
    placement: "inline",
    axes: ["radiusScale", "padding"],
    restingRadius: 0.8,
    sizeParts: ["inner"],
    baseVar: "--background",
    choices: [
      {
        id: "look",
        options: [
          { id: "fill" },
          {
            id: "line",
            css: "&{--control-bg:transparent;--control-fill:transparent;--cs-line:var(--input)}",
          },
          {
            id: "underline",
            css:
              "&{--cs-radius:0px;--control-bg:transparent;--control-fill:transparent;--control-fill-hover:transparent;" +
              "background-image:linear-gradient(var(--cs-underline,var(--input)),var(--cs-underline,var(--input)));" +
              "background-position:0 100%;background-size:100% 1px;background-repeat:no-repeat}" +
              "&:is(:focus-visible,:has(:focus-visible),[data-sample-focus]){--control-edge-focus:transparent;--control-halo:transparent;" +
              "--cs-underline:var(--cs-focus,var(--theme-foreground));background-size:100% 2px}",
          },
        ],
      },
      {
        id: "focus",
        options: [
          { id: "halo" },
          {
            id: "line",
            css: "&{--control-halo:transparent;--control-edge-focus:var(--theme-foreground)}",
          },
          {
            id: "primary",
            css: "&{--cs-focus:var(--theme-primary);--control-edge-focus:var(--theme-primary);--control-halo:color-mix(in oklab,var(--theme-primary) 22%,transparent)}",
          },
        ],
      },
    ],
  },
  {
    key: "switch",
    group: "controls",
    selectors: [".cs-switch"],
    placement: "inline",
    axes: [],
    baseVar: "--primary",
    choices: [
      {
        id: "on",
        options: [
          { id: "primary" },
          { id: "green", css: "&{--primary:var(--success);--primary-foreground:oklch(1 0 0)}" },
        ],
      },
      {
        id: "size",
        resting: "medium",
        options: [
          { id: "small", css: "&{zoom:.84}" },
          { id: "medium" },
          { id: "large", css: "&{zoom:1.25}" },
        ],
      },
      {
        id: "shape",
        options: [
          // The style pack decides it: round, or squared along with the rest.
          { id: "follow" },
          { id: "round", css: "&,&>*{--cs-radius:9999px}" },
          { id: "soft", css: "&{--cs-radius:6px}&>*{--cs-radius:4px}" },
          { id: "square", css: "&{--cs-radius:2px}&>*{--cs-radius:1px}" },
        ],
      },
    ],
  },
  {
    key: "checkbox",
    group: "controls",
    selectors: [".cs-checkbox", ".cs-radio"],
    placement: "inline",
    axes: [],
    baseVar: "--primary",
    choices: [
      {
        id: "on",
        options: [
          { id: "primary" },
          { id: "green", css: "&{--primary:var(--success);--primary-foreground:oklch(1 0 0)}" },
          {
            id: "line",
            css:
              "&{--primary:var(--theme-foreground)}" +
              "&[data-state=checked]{background-color:transparent;border-color:color-mix(in oklab,var(--theme-foreground) 45%,transparent);color:var(--theme-foreground)}",
          },
        ],
      },
      {
        id: "shape",
        options: [
          { id: "soft" },
          { id: "round", css: "&{--cs-radius:9999px}" },
          { id: "square", css: "&{--cs-radius:0px}" },
        ],
      },
    ],
  },
  {
    key: "badge",
    group: "controls",
    selectors: [".cs-badge"],
    placement: "inline",
    axes: ["radiusScale"],
    restingRadius: "pill",
    baseVar: "--secondary",
    choices: [
      {
        id: "look",
        options: [
          { id: "fill" },
          {
            id: "line",
            css: `&{${BADGE_INK}background-color:transparent;border-color:color-mix(in oklab,currentColor 42%,transparent)}`,
          },
          {
            id: "dot",
            // The dot takes the badge's colour, and only the letters turn to
            // plain text. A badge that leads with an icon already has its dot.
            css:
              `&{${BADGE_INK}gap:.375rem;padding-inline:0;border-color:transparent;background-color:transparent;-webkit-text-fill-color:var(--theme-foreground)}` +
              '&:not(:has(>svg))::before{content:"";flex:none;width:.4375rem;height:.4375rem;border-radius:9999px;background-color:currentColor}',
          },
        ],
      },
      WEIGHT,
    ],
  },
  {
    key: "tabs",
    group: "controls",
    // `variant="line"` tabs are underlined by whoever placed them.
    selectors: ['[data-slot="tabs-list"]:not([data-variant="line"])'],
    parts: { tab: slots("tabs-trigger") },
    placement: "inline",
    axes: ["radiusScale", "padding"],
    restingRadius: 0.8,
    radiusParts: { "&": 1.25, tab: 1 },
    sizeParts: ["tab"],
    baseVar: "--muted",
    choices: [
      {
        id: "look",
        options: [
          { id: "track" },
          {
            id: "underline",
            css:
              "&{--cs-radius:0px;gap:.875rem;padding:0;background:linear-gradient(var(--border),var(--border)) 0 100%/100% 1px no-repeat}" +
              "&[data-orientation=vertical]{background-position:0 0;background-size:1px 100%}" +
              "& @tab{--cs-radius:0px;--tw-shadow:0 0 #0000;padding-inline:.125rem;border-color:transparent;background-color:transparent}" +
              "& @tab[data-state=active]{background:linear-gradient(var(--foreground),var(--foreground)) 0 100%/100% 2px no-repeat}" +
              "&[data-orientation=vertical] @tab{padding-inline:.625rem}" +
              "&[data-orientation=vertical] @tab[data-state=active]{background-position:0 0;background-size:2px 100%}",
          },
          {
            id: "fill",
            css:
              "&{gap:.125rem;padding:0;background-color:transparent}" +
              "& @tab[data-state=active]{--tw-shadow:0 0 #0000;background-color:var(--accent)}",
          },
        ],
      },
    ],
  },
  {
    key: "slider",
    group: "controls",
    selectors: slots("slider"),
    parts: { track: slots("slider-track"), thumb: slots("slider-thumb") },
    placement: "inline",
    axes: [],
    baseVar: "--muted",
    choices: [
      {
        id: "track",
        resting: "medium",
        options: [
          {
            id: "thin",
            css: "& @track[data-orientation=horizontal]{height:3px}& @track[data-orientation=vertical]{width:3px}",
          },
          { id: "medium" },
          {
            id: "thick",
            css: "& @track[data-orientation=horizontal]{height:12px}& @track[data-orientation=vertical]{width:12px}",
          },
        ],
      },
      {
        id: "thumb",
        options: [
          { id: "round" },
          {
            id: "bar",
            css:
              "& @thumb{width:5px;height:20px;border-radius:3px;border-color:transparent;background-color:var(--foreground)}" +
              "& @thumb[data-orientation=vertical]{width:20px;height:5px}",
          },
        ],
      },
    ],
  },

  // ── Panels ────────────────────────────────────────────────────────────────
  {
    key: "card",
    group: "panels",
    // A card on a settings page is a flat section, not a card.
    selectors: ['[data-slot="card"]:not([data-settings-panel] *)'],
    parts: { inner: slots("card-header", "card-content", "card-footer") },
    placement: "inline",
    axes: SURFACE_AXES,
    restingRadius: 1.4,
    fillTokens: ["--surface-bg", "--card"],
    baseVar: "--card",
    border: "hook",
    shadow: { kind: "token", tokens: ["--card-shadow"] },
    paddingParts: ["inner"],
    restingTonality: INLINE_TONALITY,
  },
  {
    key: "alert",
    group: "panels",
    selectors: slots("alert"),
    placement: "inline",
    axes: ["radiusScale", "padding"],
    restingRadius: 1,
    baseVar: "--card",
    restingTonality: INLINE_TONALITY,
    choices: [
      {
        id: "look",
        options: [
          { id: "fill" },
          {
            id: "bar",
            css: "&{--cs-radius:0px;background:linear-gradient(currentColor,currentColor) 0 0/3px 100% no-repeat}",
          },
          {
            id: "line",
            css: "&{background-color:transparent;border-color:color-mix(in oklab,currentColor 45%,transparent)}",
          },
        ],
      },
    ],
  },
  {
    key: "table",
    group: "panels",
    // A page's own table, and the one in an answer, which is a rich block.
    selectors: [...slots("table-container"), ANSWER_TABLE],
    parts: {
      body: [...slots("table-body"), `${ANSWER_TABLE} tbody`],
      row: [...slots("table-row"), `${ANSWER_TABLE} tr`],
      cell: [...slots("table-cell", "table-head"), `${ANSWER_TABLE} :is(th,td)`],
    },
    placement: "inline",
    axes: ["fill", "border", "radiusScale", "padding", "tonality"],
    paintsFill: true,
    baseVar: "--card",
    border: "box",
    paddingParts: ["cell"],
    choices: [
      {
        id: "rules",
        options: [
          { id: "rows" },
          {
            id: "zebra",
            css:
              "& @row,& @cell{border-color:transparent}" +
              "& @body>@row:nth-child(even):not(:hover,[data-state=selected]){background-color:color-mix(in oklab,var(--foreground) 4%,transparent)}",
          },
          { id: "grid", css: "& @cell+@cell{border-inline-start:1px solid var(--border)}" },
          { id: "none", css: "& @row,& @cell{border-color:transparent}" },
        ],
      },
    ],
  },
  {
    key: "sidebar",
    group: "panels",
    // The conversation list, and the sidebar of every page that has its own.
    selectors: slots("sidebar-inner", "conversation-list"),
    parts: {
      row: slots("sidebar-menu-button", "conversation-row"),
      rowInner: slots("conversation-row-button"),
      edge: slots("sidebar-container", "conversation-sidebar"),
    },
    placement: "inline",
    axes: ["fill", "radiusScale", "padding", "tonality"],
    restingRadius: 0.8,
    radiusParts: { row: 1, rowInner: 1 },
    fillTokens: ["--sidebar", "--background"],
    paintsFill: true,
    baseVar: "--sidebar",
    paddingParts: ["row", "rowInner"],
    hasRows: true,
    restingTonality: INLINE_TONALITY,
    choices: [
      {
        id: "selected",
        options: [
          { id: "fill" },
          {
            id: "bar",
            css: "& @row[data-active=true]:not([data-selected]){--cs-radius:0px;background:linear-gradient(var(--primary),var(--primary)) 0 0/2px 100% no-repeat}",
          },
          {
            id: "bold",
            css: "& @row[data-active=true]:not([data-selected]){--font-weight-medium:700;background-color:transparent}",
          },
        ],
      },
      {
        id: "edge",
        options: [{ id: "line" }, { id: "none", css: "body @edge{border-color:transparent}" }],
      },
    ],
  },

  // ── Overlays ──────────────────────────────────────────────────────────────
  {
    key: "dropdownMenu",
    group: "overlays",
    selectors: slots(
      "dropdown-menu-content",
      "dropdown-menu-sub-content",
      "context-menu-content",
      "context-menu-sub-content",
      "menubar-content",
      "menubar-sub-content"
    ),
    parts: {
      row: ["dropdown-menu", "context-menu", "menubar"].flatMap((menu) =>
        slots(
          `${menu}-item`,
          `${menu}-checkbox-item`,
          `${menu}-radio-item`,
          `${menu}-sub-trigger`,
          `${menu}-label`
        )
      ),
    },
    placement: "portaled",
    axes: OVERLAY_AXES,
    restingRadius: 0.8,
    radiusParts: { "&": 1, row: 0.75 },
    fillTokens: ["--popover"],
    baseVar: "--popover",
    border: "hook",
    shadow: OVERLAY_SHADOW,
    paddingParts: ["row"],
    hasRows: true,
    restingTonality: OVERLAY_TONALITY,
    choices: [ROW_HIGHLIGHT],
  },
  {
    key: "select",
    group: "overlays",
    selectors: slots("select-content", "combobox-content"),
    parts: {
      row: slots("select-item", "combobox-item"),
      list: slots("select-viewport", "combobox-list"),
    },
    placement: "portaled",
    axes: OVERLAY_AXES,
    restingRadius: 0.8,
    radiusParts: { "&": 1, row: 0.75 },
    fillTokens: ["--popover"],
    baseVar: "--popover",
    border: "hook",
    shadow: OVERLAY_SHADOW,
    paddingParts: ["list", "row"],
    hasRows: true,
    restingTonality: OVERLAY_TONALITY,
    choices: [ROW_HIGHLIGHT],
  },
  {
    key: "popover",
    group: "overlays",
    selectors: slots("popover-content"),
    placement: "portaled",
    axes: OVERLAY_AXES,
    restingRadius: 0.8,
    fillTokens: ["--popover"],
    baseVar: "--popover",
    border: "hook",
    shadow: OVERLAY_SHADOW,
    restingTonality: OVERLAY_TONALITY,
  },
  {
    key: "hoverCard",
    group: "overlays",
    selectors: slots("hover-card-content"),
    placement: "portaled",
    axes: OVERLAY_AXES,
    restingRadius: 0.8,
    fillTokens: ["--popover"],
    baseVar: "--popover",
    border: "hook",
    shadow: OVERLAY_SHADOW,
    restingTonality: OVERLAY_TONALITY,
  },
  {
    key: "command",
    group: "overlays",
    selectors: [COMMAND_DIALOG],
    parts: { row: ["[cmdk-item]"], group: ["[cmdk-group]"] },
    placement: "portaled",
    axes: OVERLAY_AXES,
    restingRadius: 1.4,
    radiusParts: { "&": 1, row: 0.45 },
    fillTokens: ["--popover"],
    baseVar: "--popover",
    border: "hook",
    shadow: OVERLAY_SHADOW,
    paddingParts: ["group", "row"],
    hasRows: true,
    restingTonality: OVERLAY_TONALITY,
  },
  {
    key: "tooltip",
    group: "overlays",
    selectors: slots("tooltip-content"),
    placement: "portaled",
    axes: ["radiusScale", "elevation", "motion"],
    restingRadius: 0.8,
    baseVar: "--foreground",
    shadow: { kind: "direct" },
    restingTonality: { amount: "overlay", blur: "subtle" },
    choices: [
      {
        id: "look",
        options: [
          { id: "ink" },
          {
            id: "paper",
            css:
              "&{--foreground:var(--theme-popover);--background:var(--theme-popover-foreground);" +
              "box-shadow:var(--overlay-ring),var(--cs-shadow,var(--overlay-drop))}",
          },
        ],
      },
    ],
  },
  {
    key: "toast",
    group: "overlays",
    // Sonner styles its toasts at (0,2,0), which these two attributes match.
    selectors: ['[data-sonner-toast][data-styled="true"]'],
    placement: "portaled",
    axes: ["fill", "border", "elevation", "radiusScale", "tonality"],
    restingRadius: 1,
    fillTokens: ["--normal-bg"],
    baseVar: "--popover",
    border: "hook",
    hooks: { line: "--normal-border", radius: "--border-radius" },
    shadow: { kind: "direct" },
    restingTonality: OVERLAY_TONALITY,
    choices: [
      {
        // Read by the `<Toaster>` itself, which owns where toasts go.
        id: "position",
        options: [
          { id: "bottom-right" },
          { id: "top-right" },
          { id: "bottom-center" },
          { id: "top-center" },
        ],
      },
    ],
  },

  // ── Dialogs ───────────────────────────────────────────────────────────────
  {
    key: "dialog",
    group: "dialogs",
    selectors: ['[data-slot="dialog-content"]:not(:has(>[data-slot="command"]))'],
    parts: { overlay: slots("dialog-overlay") },
    placement: "portaled",
    axes: DIALOG_AXES,
    restingRadius: 1.4,
    fillTokens: ["--popover"],
    baseVar: "--popover",
    border: "hook",
    shadow: OVERLAY_SHADOW,
    restingTonality: DIALOG_TONALITY,
  },
  {
    key: "alertDialog",
    group: "dialogs",
    selectors: slots("alert-dialog-content"),
    parts: { overlay: slots("alert-dialog-overlay") },
    placement: "portaled",
    axes: DIALOG_AXES,
    restingRadius: 1.4,
    fillTokens: ["--popover"],
    baseVar: "--popover",
    border: "hook",
    shadow: OVERLAY_SHADOW,
    restingTonality: DIALOG_TONALITY,
  },
  {
    key: "sheet",
    group: "dialogs",
    selectors: slots("sheet-content"),
    parts: { overlay: slots("sheet-overlay"), inner: slots("sheet-header", "sheet-footer") },
    placement: "portaled",
    axes: EDGE_PANEL_AXES,
    restingRadius: 0,
    fillTokens: ["--background"],
    baseVar: "--background",
    border: "side",
    shadow: OVERLAY_SHADOW,
    paddingParts: ["inner"],
    restingTonality: DIALOG_TONALITY,
  },
  {
    key: "drawer",
    group: "dialogs",
    selectors: slots("drawer-content"),
    parts: { overlay: slots("drawer-overlay"), inner: slots("drawer-header", "drawer-footer") },
    placement: "portaled",
    axes: EDGE_PANEL_AXES,
    restingRadius: 1,
    fillTokens: ["--background"],
    baseVar: "--background",
    border: "color",
    shadow: { kind: "direct" },
    paddingParts: ["inner"],
    restingTonality: DIALOG_TONALITY,
  },

  // ── Conversation ──────────────────────────────────────────────────────────
  {
    key: "aiMessage",
    group: "chat",
    // Only the user's own message is a bubble; the assistant's has no fill.
    selectors: ['.is-user [data-slot="ai-message-content"]'],
    parts: {
      // What sits on a ground of its own inside the bubble keeps its colours.
      inset: ["[data-rich-block]", "[data-surface-layer]", ".bg-card", ".bg-background"],
    },
    placement: "inline",
    axes: ["elevation", "radiusScale", "padding", "tonality"],
    restingRadius: 1.6,
    baseVar: "--secondary",
    shadow: { kind: "direct" },
    restingTonality: INLINE_TONALITY,
    choices: [
      {
        id: "look",
        options: [
          { id: "fill" },
          {
            id: "tint",
            css: "&{--secondary:color-mix(in oklab,var(--theme-primary) 12%,var(--theme-background));background-color:var(--secondary)}",
          },
          {
            id: "primary",
            css:
              `&{--secondary:var(--theme-primary);background-color:var(--secondary);${INK_ON_PRIMARY}}` +
              `& @inset{${INK_ON_PAGE}}`,
          },
          {
            id: "line",
            css: "&{--secondary:transparent;border:1px solid var(--input);background-color:transparent}",
          },
        ],
      },
    ],
  },
  {
    key: "aiTool",
    group: "chat",
    selectors: ["[data-tool-row]"],
    placement: "inline",
    axes: ["radiusScale", "padding"],
    restingRadius: 0.8,
    baseVar: "--muted",
    choices: [
      {
        id: "look",
        options: [
          { id: "bare" },
          // Level with the text: what reaches past it is cut off by the message.
          {
            id: "line",
            css: "&{margin-inline:0;padding-inline:.625rem;border:1px solid var(--border)}",
          },
          {
            id: "fill",
            css:
              "&{margin-inline:0;padding-inline:.625rem;background-color:var(--control-fill)}" +
              "&:hover{background-color:var(--control-fill-hover)}",
          },
        ],
      },
    ],
  },
  {
    key: "aiCodeBlock",
    group: "chat",
    selectors: [
      '[data-rich-block="code"]',
      '[data-rich-block="diff"]',
      '[data-slot="ai-code-block"]',
      // The same block while the answer is still being written.
      '[data-streamdown="code-block"]',
    ],
    parts: { body: ["[data-code-body]", '[data-streamdown="code-block-body"]'] },
    placement: "inline",
    axes: SURFACE_AXES,
    restingRadius: 1,
    paintsFill: true,
    baseVar: "--card",
    border: "color",
    shadow: { kind: "direct" },
    paddingParts: ["body"],
  },
  {
    key: "aiArtifact",
    group: "chat",
    // The card in the conversation. The panel it opens into is not a card.
    selectors: ["[data-output-card]"],
    parts: { inner: slots("ai-artifact-header") },
    placement: "inline",
    axes: SURFACE_AXES,
    restingRadius: 1.4,
    fillTokens: ["--background"],
    baseVar: "--background",
    border: "color",
    shadow: { kind: "token", tokens: ["--elevation-1", "--elevation-2"] },
    paddingParts: ["inner"],
    restingTonality: INLINE_TONALITY,
  },
  {
    key: "aiTerminal",
    group: "chat",
    selectors: ['[data-slot="ai-terminal"]', "[data-terminal-block]"],
    parts: { body: ["[data-terminal-body]"] },
    placement: "inline",
    axes: ["border", "elevation", "radiusScale", "padding"],
    restingRadius: 0.8,
    baseVar: "--terminal-surface",
    border: "color",
    shadow: { kind: "direct" },
    paddingParts: ["body"],
    restingTonality: { amount: "glass", blur: "regular" },
  },
]

export const COMPONENT_STYLE_BY_KEY = Object.fromEntries(
  COMPONENT_STYLE_REGISTRY.map((entry) => [entry.key, entry])
) as Readonly<Record<ComponentStyleKey, ComponentStyleEntry>>

export const COMPONENT_STYLE_GROUPS: readonly ComponentStyleGroup[] = [
  "controls",
  "panels",
  "overlays",
  "dialogs",
  "chat",
]

/** The option a choice rests on, which is the one nothing is stored for. */
export function restingOption(choice: ComponentChoice): string {
  return choice.resting ?? choice.options[0].id
}
