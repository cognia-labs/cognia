/**
 * Pure single-line text-key interpreter shared by modal prompt overlays
 * (e.g. {@link ../components/overlays/ProviderKeyOverlay.tsx} and
 * {@link ../components/overlays/HistorySearch.tsx}).
 *
 * Centralizes `Ctrl+U` clear, grapheme-safe `Backspace`/`Delete`, and
 * printable non-mouse text input so overlays don't repeat the same mouse-report
 * and modifier guards.
 */
import type { Key } from "ink"

import { isMouseSequence } from "./mouse"
import { previousGraphemeBoundary } from "../text/graphemes"

export type TextInputKey = Partial<
  Pick<
    Key,
    | "ctrl"
    | "meta"
    | "tab"
    | "backspace"
    | "delete"
    | "return"
    | "escape"
    | "upArrow"
    | "downArrow"
    | "leftArrow"
    | "rightArrow"
    | "pageUp"
    | "pageDown"
  >
>

export interface SingleLineTextKeyHandlers {
  /** Full-value updater used when a granular handler isn't supplied. */
  onChange?: (next: string) => void
  /** Granular backspace/delete handler (takes precedence over `onChange`). */
  onBackspace?: () => void
  /** Granular printable-input handler (takes precedence over `onChange`). */
  onChar?: (input: string) => void
  /** Granular `Ctrl+U` clear handler (takes precedence over `onChange("")`). */
  onClear?: () => void
  /** When `true`, allow `key.tab` input as printable text; defaults to `false`. */
  allowTab?: boolean
}

/**
 * Interpret a single Ink keypress for an end-anchored single-line text field.
 * Returns `true` when the key was handled, `false` otherwise.
 */
export function handleSingleLineTextKey(
  input: string,
  key: TextInputKey,
  value: string,
  handlers: SingleLineTextKeyHandlers
): boolean {
  if (key.ctrl && (input === "u" || input === "U")) {
    if (handlers.onClear) {
      handlers.onClear()
      return true
    }
    if (handlers.onChange) {
      handlers.onChange("")
      return true
    }
    return false
  }
  if (key.backspace || key.delete) {
    if (handlers.onBackspace) {
      handlers.onBackspace()
      return true
    }
    if (handlers.onChange) {
      const prev = previousGraphemeBoundary(value, value.length)
      handlers.onChange(value.slice(0, prev))
      return true
    }
    return false
  }
  const isNavKey =
    key.escape ||
    key.return ||
    key.upArrow ||
    key.downArrow ||
    key.leftArrow ||
    key.rightArrow ||
    key.pageUp ||
    key.pageDown
  if (
    input &&
    !input.includes("\r") &&
    !input.includes("\n") &&
    !key.ctrl &&
    !key.meta &&
    !isNavKey &&
    (handlers.allowTab || !key.tab) &&
    !isMouseSequence(input)
  ) {
    if (handlers.onChar) {
      handlers.onChar(input)
      return true
    }
    if (handlers.onChange) {
      handlers.onChange(value + input)
      return true
    }
  }
  return false
}
