/**
 * Translate a raw Ink key event into a high-level editor intent. Pure: all the
 * decision logic lives here so the `Input` component's `useInput` callback stays
 * a two-line `dispatch(interpretKey(...))`, and every branch is unit-tested
 * without rendering Ink.
 */
import { DEFAULT_KEYBINDINGS, matchKeySpec } from "./keybindings"
import { isMouseSequence } from "./mouse"

export interface KeyFlags {
  upArrow?: boolean
  downArrow?: boolean
  leftArrow?: boolean
  rightArrow?: boolean
  home?: boolean
  end?: boolean
  return?: boolean
  escape?: boolean
  tab?: boolean
  backspace?: boolean
  delete?: boolean
  ctrl?: boolean
  shift?: boolean
  meta?: boolean
}

export interface KeyContext {
  /** A slash/file completion popup is open. */
  popupOpen: boolean
  /** Cursor is on the first visual line (gates history-up vs move-up). */
  onFirstLine: boolean
  /** Cursor is on the last visual line (gates history-down vs move-down). */
  onLastLine: boolean
  /** True when the character immediately before the cursor is a trailing `\`
   * so plain Enter inserts a continuation newline (P24). */
  endsWithBackslash?: boolean
  /** Host platform override for deterministic tests (defaults to `process.platform`). */
  platform?: NodeJS.Platform
}

export type KeyIntent =
  | { type: "submit" }
  | { type: "newline" }
  /** Delete the trailing `\` before the cursor and insert a newline (`\` + Enter, P24). */
  | { type: "newline-continuation" }
  | { type: "insert"; text: string }
  | { type: "backspace" }
  | { type: "delete-word" }
  /** Kill from the cursor to the start of the line (Ctrl+U). */
  | { type: "kill-to-start" }
  /** Kill from the cursor to the end of the line (Ctrl+K). */
  | { type: "kill-to-end" }
  /** Undo the last text edit (Ctrl+Z). */
  | { type: "undo" }
  /** Redo the last undone edit (Ctrl+Y). */
  | { type: "redo" }
  | {
      type: "move"
      dir: "left" | "right" | "up" | "down" | "home" | "end" | "word-left" | "word-right"
    }
  | { type: "history"; dir: "up" | "down" }
  | { type: "popup-move"; delta: number }
  | { type: "popup-accept" }
  /** Tab on an open popup: complete in place (insert) rather than submit/accept. */
  | { type: "popup-complete" }
  /** Shift+Tab on an open mention popup: toggle the highlighted skill's enabled
   * state in place (●/○) without inserting it. */
  | { type: "popup-toggle" }
  | { type: "popup-cancel" }
  | { type: "interrupt" }
  | { type: "none" }

export function interpretKey(
  input: string,
  key: KeyFlags,
  ctx: KeyContext,
  /** Resolved editor key bindings; defaults preserve the historic emacs chords. */
  bindings: Record<string, string> = DEFAULT_KEYBINDINGS
): KeyIntent {
  // Ctrl+C is handled by the App's global handler (double-press-to-exit + hint);
  // the composer ignores it so the two handlers don't race.
  if (key.ctrl && input === "c") return { type: "none" }

  // Mouse reports (wheel/click) leak in as plain text when SGR tracking is on in
  // fullscreen; the App routes the wheel to the scroll viewport, so the composer
  // just drops them instead of inserting `[<…M` as literal characters.
  if (isMouseSequence(input)) return { type: "none" }

  if (key.escape) return ctx.popupOpen ? { type: "popup-cancel" } : { type: "interrupt" }

  if (key.tab) {
    if (!ctx.popupOpen) return { type: "none" }
    // Shift+Tab toggles the highlighted skill's enabled state; plain Tab completes.
    return key.shift ? { type: "popup-toggle" } : { type: "popup-complete" }
  }

  // Ctrl+J is the universal POSIX newline fallback (works in Terminal.app,
  // default iTerm2, tmux, SSH without Kitty CSI u, P24). On POSIX, Ctrl+J also
  // arrives as raw LF (`\n`, !key.return); on Windows consoles raw `\n` can be
  // plain Enter, so only `key.ctrl && input === "j"` is treated as Ctrl+J there.
  const platform = ctx.platform ?? process.platform
  if (
    (key.ctrl && input.toLowerCase() === "j") ||
    (!key.return && input === "\n" && platform !== "win32")
  ) {
    if (ctx.popupOpen) return { type: "popup-accept" }
    return { type: "newline" }
  }

  // Enter / submit. Ink names a carriage return (`\r`) and the kitty-protocol
  // Enter as `return` (→ `key.return`). Windows consoles may deliver Enter as
  // bare `\n` or `\r\n` without setting `key.return`.
  if (
    key.return ||
    input === "\r" ||
    input === "\r\n" ||
    (input === "\n" && platform === "win32")
  ) {
    if (ctx.popupOpen) return { type: "popup-accept" }
    if (key.shift || key.meta) return { type: "newline" }
    if (ctx.endsWithBackslash) return { type: "newline-continuation" }
    return { type: "submit" }
  }

  if (key.home) return { type: "move", dir: "home" }
  if (key.end) return { type: "move", dir: "end" }

  if (key.upArrow) {
    if (ctx.popupOpen) return { type: "popup-move", delta: -1 }
    return ctx.onFirstLine ? { type: "history", dir: "up" } : { type: "move", dir: "up" }
  }
  if (key.downArrow) {
    if (ctx.popupOpen) return { type: "popup-move", delta: 1 }
    return ctx.onLastLine ? { type: "history", dir: "down" } : { type: "move", dir: "down" }
  }

  // Ctrl/Alt + arrow jumps by word; a bare arrow moves one column. Terminals that
  // don't send the modifier degrade gracefully to single-column movement.
  if (key.leftArrow) return { type: "move", dir: key.ctrl || key.meta ? "word-left" : "left" }
  if (key.rightArrow) return { type: "move", dir: key.ctrl || key.meta ? "word-right" : "right" }

  // Backspace and the Del key are conflated on purpose: many terminals report the
  // Backspace key as `key.delete` (raw 0x7F), so treating Del as forward-delete
  // would break Backspace. Both delete the character to the left.
  if (key.backspace || key.delete) return { type: "backspace" }

  // Emacs-style line motions + kills (rebindable via the keybindings table; the
  // defaults are ctrl+a / ctrl+e / ctrl+w / ctrl+u / ctrl+k).
  if (matchKeySpec(bindings.lineHome ?? "", input, key)) return { type: "move", dir: "home" }
  if (matchKeySpec(bindings.lineEnd ?? "", input, key)) return { type: "move", dir: "end" }
  if (matchKeySpec(bindings.deleteWord ?? "", input, key)) return { type: "delete-word" }
  if (matchKeySpec(bindings.lineKillToStart ?? "", input, key)) return { type: "kill-to-start" }
  if (matchKeySpec(bindings.lineKillToEnd ?? "", input, key)) return { type: "kill-to-end" }
  if (matchKeySpec(bindings.undo ?? "", input, key)) return { type: "undo" }
  if (matchKeySpec(bindings.redo ?? "", input, key)) return { type: "redo" }

  // Printable text (ignore other control chords).
  if (input && !key.ctrl && !key.meta) return { type: "insert", text: input }

  return { type: "none" }
}
