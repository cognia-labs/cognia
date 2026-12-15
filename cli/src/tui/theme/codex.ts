/**
 * Reuse the user's Codex CLI theme — but ONLY its code-block syntax-highlight
 * choice, because Codex's `tui.theme` (a syntect/`.tmTheme` name) controls only
 * highlighting and diffs, not semantic UI chrome (openai/codex#21130). So the
 * reuse path keeps our own UI palette (classic) and overrides just the
 * `code*` tokens, mapped from the Codex theme name to a curated palette.
 *
 * Opt-in: consulted only when the CLI's `theme` is `"codex"` (see
 * {@link ./resolve}). Reads `tui.theme` from `~/.codex/config.toml` via
 * `smol-toml`.
 */
import path from "node:path"
import { parse as parseToml } from "smol-toml"

import { DARK, LIGHT } from "./builtins"
import type { ThemeFileReader } from "./claude-code"
import { expandPalette, type BaseColors, type ThemePalette } from "./palette"

export interface CodexThemeOptions {
  /** OS home (`~`). The Codex config lives at `<osHome>/.codex/config.toml`. */
  osHome: string
  read: ThemeFileReader
}

/**
 * Extract the `tui.theme` value from a Codex `config.toml`, supporting both the
 * dotted form (`tui.theme = "x"`) and a `theme` key inside a `[tui]` section.
 * Returns null when absent or when the TOML cannot be parsed.
 */
export function parseCodexThemeName(toml: string): string | null {
  try {
    const parsed = parseToml(toml) as { tui?: { theme?: unknown } }
    const theme = parsed?.tui?.theme
    return typeof theme === "string" && theme.length > 0 ? theme : null
  } catch {
    return null
  }
}

/** Read the Codex highlight theme name, or null when Codex isn't configured. */
export function readCodexHighlightTheme(opts: CodexThemeOptions): string | null {
  const raw = opts.read(path.join(opts.osHome, ".codex", "config.toml"))
  if (raw === null) return null
  return parseCodexThemeName(raw)
}

/**
 * Codex's own default syntax theme when the user hasn't pinned `tui.theme`:
 * Codex auto-selects `catppuccin-mocha` for dark terminals (and `catppuccin-latte`
 * for light ones). We default the reuse to the dark variant so an unconfigured
 * Codex still resembles Codex out of the box (its UI accent is cyan, which the
 * `ansi` base already reproduces) instead of falling back to our own default.
 */
export const CODEX_DEFAULT_HIGHLIGHT_THEME = "catppuccin-mocha"

// Curated mapping of well-known Codex/bat theme names to a base palette we use
// to derive the code-block tokens. We can't reproduce all 32 .tmThemes, so an
// unknown name falls back to a neutral dark base — the user still gets a themed,
// consistent code block, and the name is surfaced for transparency.
const CODEX_BASES: Record<string, BaseColors> = {
  dracula: {
    accent: "#bd93f9",
    secondary: "#ff79c6",
    info: "#8be9fd",
    success: "#50fa7b",
    warning: "#f1fa8c",
    danger: "#ff5555",
    muted: "#6272a4",
  },
  "gruvbox-dark": {
    accent: "#fabd2f",
    secondary: "#d3869b",
    info: "#83a598",
    success: "#b8bb26",
    warning: "#fe8019",
    danger: "#fb4934",
    muted: "#928374",
  },
  "catppuccin-mocha": {
    accent: "#cba6f7",
    secondary: "#f5c2e7",
    info: "#89dceb",
    success: "#a6e3a1",
    warning: "#f9e2af",
    danger: "#f38ba8",
    muted: "#6c7086",
  },
  "tokyonight-storm": DARK,
  // Codex's own defaults (auto-selected by terminal background): mocha for dark
  // terminals, latte for light ones. Both are mapped so a user who pins either
  // in `~/.codex/config.toml` gets the matching light/dark code palette.
  "catppuccin-latte": {
    accent: "#8839ef",
    secondary: "#ea76cb",
    info: "#04a5e5",
    success: "#40a02b",
    warning: "#df8e1d",
    danger: "#d20f39",
    muted: "#9ca0b0",
  },
  "solarized-light": {
    accent: "#268bd2",
    secondary: "#d33682",
    info: "#2aa198",
    success: "#859900",
    warning: "#b58900",
    danger: "#dc322f",
    muted: "#93a1a1",
  },
  "solarized-dark": {
    accent: "#268bd2",
    secondary: "#d33682",
    info: "#2aa198",
    success: "#859900",
    warning: "#b58900",
    danger: "#dc322f",
    muted: "#586e75",
  },
  nord: {
    accent: "#88c0d0",
    secondary: "#b48ead",
    info: "#81a1c1",
    success: "#a3be8c",
    warning: "#ebcb8b",
    danger: "#bf616a",
    muted: "#4c566a",
  },
  "one-dark": {
    accent: "#61afef",
    secondary: "#c678dd",
    info: "#56b6c2",
    success: "#98c379",
    warning: "#e5c07b",
    danger: "#e06c75",
    muted: "#5c6370",
  },
  monokai: {
    accent: "#66d9ef",
    secondary: "#ae81ff",
    info: "#a6e22e",
    success: "#a6e22e",
    warning: "#e6db74",
    danger: "#f92672",
    muted: "#75715e",
  },
  "github-dark": {
    accent: "#58a6ff",
    secondary: "#d2a8ff",
    info: "#79c0ff",
    success: "#3fb950",
    warning: "#d29922",
    danger: "#f85149",
    muted: "#8b949e",
  },
  "github-light": LIGHT,
}

const CODEX_FALLBACK: BaseColors = {
  ...DARK,
  muted: "#808080",
}

/** The code-block token keys a Codex reuse overrides — UI tokens stay untouched. */
const CODE_TOKENS = [
  "codeKeyword",
  "codeString",
  "codeNumber",
  "codeComment",
  "codeFunction",
  "codeBuiltin",
] as const

/**
 * Build the code-block-only token overrides for a Codex theme name. Returns just
 * the `code*` tokens (plus `codeHighlight` = the name) so the caller can layer
 * them onto an otherwise-classic UI palette.
 */
export function codexCodeOverrides(name: string): Partial<ThemePalette> {
  const base = CODEX_BASES[name] ?? CODEX_FALLBACK
  const full = expandPalette(base)
  const out: Partial<ThemePalette> = { codeHighlight: name }
  for (const key of CODE_TOKENS) out[key] = full[key]
  return out
}
