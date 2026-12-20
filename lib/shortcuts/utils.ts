// Chord-normalisation, key-event capture, and platform-aware formatting.
// Extracted from `stores/canvas/keybinding-store.ts` so both the canvas
// keybinding UI and the new unified shortcut panel can share one
// implementation. Behaviour is intentionally identical to the original
// canvas helpers — see `lib/shortcuts/utils.test.ts` for the ported
// regression cases.

import { usesAppleModifierGlyphs } from "@/lib/platform/os"

import type { Chord, ShortcutScope } from "./types"

const MODIFIER_ORDER = ["ctrl", "alt", "shift", "meta"] as const

/**
 * Canonicalises a chord string so equivalent expressions compare equal:
 *   - whitespace stripped
 *   - lowercase
 *   - modifiers sorted in `ctrl → alt → shift → meta` order
 *   - non-modifier keys sorted lexicographically among themselves
 *
 * Returns the chord joined with `+`. Identity for chords already in
 * canonical form.
 */
export function normalizeKeyCombo(keyCombo: string): Chord {
  return keyCombo
    .split("+")
    .map((key) => key.trim().toLowerCase())
    .sort((a, b) => {
      const aIdx = MODIFIER_ORDER.indexOf(a as (typeof MODIFIER_ORDER)[number])
      const bIdx = MODIFIER_ORDER.indexOf(b as (typeof MODIFIER_ORDER)[number])
      if (aIdx !== -1 && bIdx !== -1) return aIdx - bIdx
      if (aIdx !== -1) return -1
      if (bIdx !== -1) return 1
      return a.localeCompare(b)
    })
    .join("+")
}

/**
 * Reads a `KeyboardEvent` and returns a chord string in the same shape the
 * settings UI persists. Renderer shortcuts fold Ctrl and Meta together.
 * The OS registers global shortcuts against distinct physical modifiers.
 */
export function parseKeyEvent(event: KeyboardEvent, scope: ShortcutScope = "app"): Chord {
  if (typeof event.key !== "string" || event.key.length === 0) return ""

  const parts: string[] = []

  const global = scope === "global"
  if (event.ctrlKey || (!global && event.metaKey)) parts.push("Ctrl")
  if (event.altKey) parts.push("Alt")
  if (event.shiftKey) parts.push("Shift")
  if (global && event.metaKey) parts.push("Meta")

  // The Space key reports `event.key === " "`, which would normalize to an empty
  // token; name it so chords like `ctrl+shift+space` round-trip (matching the
  // Rust chord grammar). `+` and `_` are the Shift-variants of the `=` and `-`
  // physical keys — fold them to the unshifted key so a chord can never contain
  // `+` (which is also the token separator) and so e.g. Ctrl+= and Ctrl+Shift+=
  // address the same binding, the convention VS Code uses for zoom.
  //
  // Global registration uses KeyA..Z and Digit0..9 even when a modifier
  // changes the printed character (⌥D → ∂). In-app text input keeps the
  // printed character except for Alt+digit shortcuts (⌥1 → ¡).
  const physical = global
    ? /^(?:Key|Digit)([A-Z0-9])$/.exec(event.code)?.[1]
    : event.altKey
      ? /^Digit([0-9])$/.exec(event.code)?.[1]
      : undefined
  const raw =
    physical ??
    (event.key === " " ? "Space" : event.key === "+" ? "=" : event.key === "_" ? "-" : event.key)
  const key = raw.length === 1 ? raw.toUpperCase() : raw
  if (!["Control", "Alt", "Shift", "Meta"].includes(key)) {
    parts.push(key)
  }

  return parts.join("+")
}

// Renderer shortcuts use the platform command modifier.
const MAC_GLYPHS: Record<string, string> = {
  ctrl: "⌘",
  control: "⌘",
  cmd: "⌘",
  meta: "⌘",
  super: "⌘",
  alt: "⌥",
  option: "⌥",
  shift: "⇧",
}

const MAC_GLOBAL_GLYPHS: Record<string, string> = { ...MAC_GLYPHS, ctrl: "⌃", control: "⌃" }

const PC_LABELS: Record<string, string> = {
  ctrl: "Ctrl",
  control: "Ctrl",
  cmd: "Win",
  meta: "Win",
  super: "Win",
  alt: "Alt",
  option: "Alt",
  shift: "Shift",
}

function isMacPlatform(): boolean {
  // The GLYPH question, not the OS-family one: an iPad with a Magic Keyboard
  // is `ios`, not `macos`, and its keys still say ⌘/⌥.
  return usesAppleModifierGlyphs()
}

/**
 * Renders a stored chord using platform-appropriate glyphs. On macOS the
 * modifiers collapse to symbols (`⌘ ⌥ ⇧`) with no `+` separator, matching
 * the OS menu-bar convention; everywhere else the `+`-separated form is
 * kept. Single-character keys are upper-cased, as both conventions write them.
 *
 * @param isMac Override the platform sniff. The selection-toolbar overlay has
 *   to pass this: it renders in a window that never hydrates the app stores and
 *   already resolves the platform itself.
 * @param scope Global shortcuts display the physical keys registered by Rust.
 */
export function formatKeybinding(
  keyCombo: Chord,
  isMac: boolean = isMacPlatform(),
  scope: ShortcutScope = "app"
): string {
  const glyphs = !isMac ? PC_LABELS : scope === "global" ? MAC_GLOBAL_GLYPHS : MAC_GLYPHS

  return keyCombo
    .split("+")
    .map((key) => {
      const lower = key.trim().toLowerCase()
      const glyph = glyphs[lower]
      if (glyph) return glyph
      return lower.length === 1 ? lower.toUpperCase() : key.trim()
    })
    .join(isMac ? "" : "+")
}

/**
 * Map a stored chord to the `aria-keyshortcuts` form (WAI-ARIA 1.2): modifier
 * names spelled out, with the folded command modifier resolved to the one this
 * platform actually uses — `Meta` on Apple keyboards, `Control` elsewhere.
 * Returns `undefined` for an unbound chord so callers can spread it straight
 * into the attribute.
 */
export function toAriaKeyShortcuts(
  keyCombo: Chord,
  isMac: boolean = isMacPlatform()
): string | undefined {
  if (!keyCombo) return undefined
  const names: Record<string, string> = {
    ctrl: isMac ? "Meta" : "Control",
    control: isMac ? "Meta" : "Control",
    cmd: "Meta",
    meta: "Meta",
    super: "Meta",
    alt: "Alt",
    option: "Alt",
    shift: "Shift",
  }
  return keyCombo
    .split("+")
    .map((key) => {
      const lower = key.trim().toLowerCase()
      const name = names[lower]
      if (name) return name
      return lower.length === 1 ? lower.toUpperCase() : key.trim()
    })
    .join("+")
}
