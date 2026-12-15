/**
 * Cross-platform clipboard write for the `/copy` command. Prefers the native
 * clipboard utility (`clip` on Windows, `pbcopy` on macOS, `xclip`/`wl-copy` on
 * Linux), and falls back to an OSC 52 terminal escape so a copy still lands in
 * the *local* clipboard when running over SSH or where no native helper exists.
 * The spawner, env, and tty writer are injected so the platform selection +
 * OSC 52 path unit-test without touching a real clipboard or terminal.
 */
import { spawn as nodeSpawn } from "node:child_process"

import { DEFAULT_OSC52_MAX_BYTES } from "../config/schema"
import { wrapForMultiplexer } from "./multiplexer"
export { wrapForMultiplexer } from "./multiplexer"

/** Minimal surface of `child_process.spawn` the writer needs. */
export type Spawn = typeof nodeSpawn

/**
 * Outcome of a clipboard write. Success carries nothing; a failure carries WHY
 * so the caller can surface a precise notice:
 * - `"too-large"` — the only viable path was OSC 52 and the text exceeds the
 *   terminal's drop threshold (see {@link DEFAULT_OSC52_MAX_BYTES}).
 * - `"unavailable"` — no clipboard mechanism worked (no helper, helper failed,
 *   or the OSC 52 writer threw).
 */
export type CopyResult = { ok: true } | { ok: false; reason: "unavailable" | "too-large" }

/** Map a copy failure reason to a user-facing notice string. Pure so the UI
 * mapping unit-tests without React. */
export function clipboardFailureMessage(
  reason: "unavailable" | "too-large",
  notices: { clipboardUnavailable: string; clipboardTooLarge: string }
): string {
  return reason === "too-large" ? notices.clipboardTooLarge : notices.clipboardUnavailable
}

/**
 * How aggressively to use the OSC 52 terminal-clipboard escape:
 * - `"auto"`   — OSC 52 when remote (SSH) or no native helper; otherwise the
 *   native helper, falling back to OSC 52 if it fails.
 * - `"always"` — always OSC 52 (skip the native helper entirely).
 * - `"never"`  — native helper only; no OSC 52 fallback (legacy behavior).
 */
export type Osc52Mode = "auto" | "always" | "never"

/** Pick the primary clipboard command + args for a platform (Wayland-aware on Linux, P08). */
export function clipboardCommand(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv = process.env
): { cmd: string; args: string[] } | null {
  return clipboardCommands(platform, env)[0] ?? null
}

/** Ordered list of native clipboard helpers to try on `platform` (P08). */
function clipboardCommands(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv
): Array<{ cmd: string; args: string[] }> {
  if (platform === "win32") return [{ cmd: "clip", args: [] }]
  if (platform === "darwin") return [{ cmd: "pbcopy", args: [] }]
  if (platform === "linux") {
    if (env.WAYLAND_DISPLAY) {
      return [
        { cmd: "wl-copy", args: [] },
        { cmd: "xclip", args: ["-selection", "clipboard"] },
        { cmd: "xsel", args: ["--clipboard", "--input"] },
      ]
    }
    return [
      { cmd: "xclip", args: ["-selection", "clipboard"] },
      { cmd: "xsel", args: ["--clipboard", "--input"] },
    ]
  }
  return []
}

/** The OSC 52 escape that asks the terminal to set the system clipboard to `text`. */
export function osc52Sequence(text: string): string {
  return `\x1b]52;c;${Buffer.from(text, "utf8").toString("base64")}\x07`
}

/** True when the process looks like it's running inside an SSH session. */
function isRemote(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.SSH_TTY || env.SSH_CONNECTION)
}

/**
 * Write `text` to the clipboard. Resolves `{ ok: true }` on success, or
 * `{ ok: false, reason }` when no mechanism is available, the chosen one fails,
 * or the text is too large for the OSC 52 escape — the caller turns the reason
 * into a user-facing notice (see {@link clipboardFailureMessage}).
 */
export function copyToClipboard(
  text: string,
  opts: {
    platform?: NodeJS.Platform
    spawn?: Spawn
    env?: NodeJS.ProcessEnv
    /** Terminal sink for the OSC 52 escape. Defaults to the process stdout. */
    write?: (data: string) => void
    /** OSC 52 strategy; defaults to `"auto"`. */
    osc52?: Osc52Mode
    /** Max raw UTF-8 bytes allowed through OSC 52; larger copies are skipped as
     * `too-large`. Absent ⇒ {@link DEFAULT_OSC52_MAX_BYTES}; `0` disables. */
    osc52MaxBytes?: number
  } = {}
): Promise<CopyResult> {
  const platform = opts.platform ?? process.platform
  const spawn = opts.spawn ?? nodeSpawn
  const env = opts.env ?? process.env
  const write = opts.write ?? ((data: string) => void process.stdout.write(data))
  const mode: Osc52Mode = opts.osc52 ?? "auto"
  const maxBytes = opts.osc52MaxBytes ?? DEFAULT_OSC52_MAX_BYTES
  const candidates = clipboardCommands(platform, env)

  // Many terminals silently DROP an over-long OSC 52 sequence, so a too-large
  // payload is a copy failure, not a no-op success — refuse before emitting.
  const osc52TooLarge = maxBytes > 0 && Buffer.byteLength(text, "utf8") > maxBytes

  const emitOsc52 = (): CopyResult => {
    if (osc52TooLarge) return { ok: false, reason: "too-large" }
    try {
      write(wrapForMultiplexer(osc52Sequence(text), env))
      return { ok: true }
    } catch {
      return { ok: false, reason: "unavailable" }
    }
  }

  if (mode === "always") return Promise.resolve(emitOsc52())

  // Auto: skip the native helper when remote or when none exists for the platform.
  if (mode === "auto" && (isRemote(env) || candidates.length === 0)) {
    return Promise.resolve(emitOsc52())
  }

  // Native-helper path. `never` with no helper is an honest failure; `auto`
  // already handled the no-helper case above.
  if (candidates.length === 0) return Promise.resolve({ ok: false, reason: "unavailable" })

  const tryAt = (index: number): Promise<CopyResult> =>
    new Promise<CopyResult>((resolve) => {
      const command = candidates[index]
      if (!command) {
        resolve(mode === "auto" ? emitOsc52() : { ok: false, reason: "unavailable" })
        return
      }
      let settled = false
      const next = () => {
        if (settled) return
        settled = true
        void tryAt(index + 1).then(resolve)
      }
      try {
        const child = spawn(command.cmd, command.args, { stdio: ["pipe", "ignore", "ignore"] })
        child.on("error", next)
        child.on("close", (code) => {
          if (settled) return
          if (code === 0) {
            settled = true
            resolve({ ok: true })
          } else {
            next()
          }
        })
        child.stdin?.end(text)
      } catch {
        next()
      }
    })

  return tryAt(0)
}
