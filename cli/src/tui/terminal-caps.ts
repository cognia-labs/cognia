/**
 * Canonical terminal capability and emulator detectors shared across the TUI
 * (`terminal-title.ts`, `notify.ts`, `notify-desktop.ts`, `markdown/hyperlink.ts`,
 * and `format/terminal-graphics.ts`).
 */

export type TerminalEnv = Record<string, string | undefined>

/**
 * Whether `out`/`env` can honour terminal escape sequences at all: a real TTY
 * that is not advertising `TERM=dumb`.
 */
export function isEscapeCapable(out: { isTTY?: boolean }, env: TerminalEnv = process.env): boolean {
  return Boolean(out.isTTY) && (env?.TERM ?? "") !== "dumb"
}

/** True when running inside the Kitty terminal emulator. */
export function isKittyTerminal(env: TerminalEnv = process.env): boolean {
  return Boolean(env.KITTY_WINDOW_ID) || (env.TERM ?? "").toLowerCase().includes("kitty")
}

/** True when running inside the Ghostty terminal emulator. */
export function isGhosttyTerminal(env: TerminalEnv = process.env): boolean {
  return (
    Boolean(env.GHOSTTY_RESOURCES_DIR) ||
    (env.TERM_PROGRAM ?? "").toLowerCase() === "ghostty" ||
    (env.TERM ?? "").toLowerCase().includes("ghostty")
  )
}

/** True when running inside iTerm2. */
export function isItermTerminal(env: TerminalEnv = process.env): boolean {
  return (env.TERM_PROGRAM ?? "").toLowerCase() === "iterm.app"
}

/** True when running inside WezTerm. */
export function isWeztermTerminal(env: TerminalEnv = process.env): boolean {
  return (env.TERM_PROGRAM ?? "").toLowerCase() === "wezterm"
}

/** True when running inside Windows Terminal. */
export function isWindowsTerminal(env: TerminalEnv = process.env): boolean {
  return Boolean(env.WT_SESSION)
}
