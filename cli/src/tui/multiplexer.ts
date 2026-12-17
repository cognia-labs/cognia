/**
 * Shared terminal multiplexer DCS passthrough helpers (tmux + GNU screen).
 *
 * Used by OSC 52 clipboard (`clipboard.ts`), desktop notifications
 * (`notify-desktop.ts`), and inline Kitty/iTerm2 graphics (`terminal-graphics.ts`)
 * so multiplexer detection and escape doubling stay consistent everywhere.
 */
import type { TerminalEnv } from "./terminal-caps"

const ESC = "\x1b"

/** True when stdout is running inside a tmux pane. */
export function inTmux(env: TerminalEnv = process.env): boolean {
  return Boolean(env.TMUX) || (env.TERM ?? "").startsWith("tmux")
}

/** True when stdout is running inside GNU screen (and not tmux). */
export function inScreen(env: TerminalEnv = process.env): boolean {
  return Boolean(env.STY) && !inTmux(env)
}

/** True when stdout is running inside tmux or GNU screen (including `TERM=screen*`). */
export function inMultiplexer(env: TerminalEnv = process.env): boolean {
  return inTmux(env) || inScreen(env) || (env.TERM ?? "").startsWith("screen")
}

/** Wrap an escape sequence in tmux's `DCS tmux;…ST` passthrough envelope. */
export function wrapTmuxPassthrough(sequence: string): string {
  return `${ESC}Ptmux;${sequence.replaceAll(ESC, `${ESC}${ESC}`)}${ESC}\\`
}

/** Wrap an escape sequence in GNU screen's `DCS … ST` passthrough envelope. */
export function wrapScreenPassthrough(sequence: string): string {
  return `${ESC}P${sequence}${ESC}\\`
}

/** Wrap `sequence` for tmux or GNU screen when detected, else return verbatim. */
export function wrapForMultiplexer(sequence: string, env: TerminalEnv = process.env): string {
  if (inTmux(env)) return wrapTmuxPassthrough(sequence)
  if (inScreen(env)) return wrapScreenPassthrough(sequence)
  return sequence
}
