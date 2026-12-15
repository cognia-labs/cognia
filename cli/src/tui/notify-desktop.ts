/**
 * Desktop notifications via OSC escape sequences — a real "you have a result"
 * popup from the terminal itself, so tabbing away during a long run gets you a
 * native notification (not just the in-terminal BEL, which a muted/unfocused
 * terminal may swallow). This mirrors how Claude Code notifies.
 *
 * Two forms are emitted for the widest coverage; a terminal ignores the one it
 * doesn't understand:
 *   • OSC 9  (`ESC ] 9 ; <text> BEL`) — iTerm2, WezTerm, Ghostty, Windows Terminal.
 *   • OSC 777 (`ESC ] 777 ; notify ; <title> ; <body> ST`) — urxvt / Kitty-style.
 *
 * Inside tmux the OSC would be intercepted, so each sequence is wrapped in the
 * DCS passthrough envelope (`ESC P tmux ; <payload, ESC-doubled> ESC \`) which
 * tmux forwards to the outer terminal (requires `set -g allow-passthrough on`).
 *
 * Pure + injectable (same `TitleStream` / `TitleEnv` contract as
 * `terminal-title.ts`), so it unit-tests without a real terminal and no-ops on a
 * non-TTY / `dumb` terminal.
 */
import { wrapForMultiplexer } from "./multiplexer"
import {
  isEscapeCapable,
  isGhosttyTerminal,
  isItermTerminal,
  isKittyTerminal,
  isWeztermTerminal,
  isWindowsTerminal,
} from "./terminal-caps"
import { sanitize, type TitleStream, type TitleEnv } from "./terminal-title"

const ESC = "\x1b"
const BEL = "\x07"
const ST = `${ESC}\\`

/**
 * Pick ONE notification protocol per terminal to prevent duplicate alerts on
 * terminals like WezTerm / Ghostty that implement both OSC 9 and OSC 777 (P09):
 *   - Kitty (`KITTY_WINDOW_ID` or `TERM` contains `kitty`) → native OSC 99
 *   - iTerm2 / WezTerm / Ghostty / Windows Terminal → OSC 9
 *   - VTE / urxvt / foot / others → OSC 777
 */
export function buildNotificationSequence(
  title: string,
  body = "",
  env: TitleEnv = process.env
): string {
  const t = sanitize(title) || "cognia"
  const b = sanitize(body)

  const wrap = (seq: string) => wrapForMultiplexer(seq, env)

  if (isKittyTerminal(env)) {
    // Kitty native OSC 99 notification protocol.
    if (b) {
      return (
        wrap(`${ESC}]99;i=1:d=0:p=title;${t}${ST}`) + wrap(`${ESC}]99;i=1:d=1:p=body;${b}${ST}`)
      )
    }
    return wrap(`${ESC}]99;i=1:d=1:p=title;${t}${ST}`)
  }

  if (
    isWindowsTerminal(env) ||
    isGhosttyTerminal(env) ||
    isItermTerminal(env) ||
    isWeztermTerminal(env)
  ) {
    return wrap(`${ESC}]9;${b ? `${t}: ${b}` : t}${BEL}`)
  }

  return wrap(`${ESC}]777;notify;${t};${b}${ST}`)
}

/**
 * Emit a desktop notification. No-op on a non-TTY / `dumb` terminal (piped
 * stdout in CI, etc.).
 */
export function emitDesktopNotification(
  title: string,
  body = "",
  out: TitleStream = process.stdout,
  env: TitleEnv = process.env
): void {
  if (!isEscapeCapable(out, env)) return
  out.write(buildNotificationSequence(title, body, env))
}
