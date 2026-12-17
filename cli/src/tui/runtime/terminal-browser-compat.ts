import { compareSemver, parseSemver } from "@/lib/ai/agent/external/config/runtime-version"
import {
  isEscapeCapable,
  isGhosttyTerminal,
  isItermTerminal,
  isKittyTerminal,
  isWeztermTerminal,
  type TerminalEnv,
} from "../terminal-caps"
import { inTmux } from "../multiplexer"

export interface TerminalBrowserEnvironment {
  env: TerminalEnv
  platform: NodeJS.Platform
  tty: boolean
  version: string | null
  hasWezTerm: boolean
  hasTmux: boolean
}

const atLeast = (version: string | null | undefined, minimum: string) => {
  const parsed = version && parseSemver(version)
  return Boolean(parsed && compareSemver(parsed, parseSemver(minimum)!) >= 0)
}

export const supportsPreviewAutomation = (version: string | null | undefined) =>
  atLeast(version, "0.19.0")

export type TerminalBrowserCompatibility = ReturnType<typeof terminalBrowserCompatibility>

// A positive signal is permission to *offer* a split. Only the explicit open
// can confirm graphics and automation access. No terminal command runs here.
export function terminalBrowserCompatibility({
  env,
  platform,
  tty,
  version,
  hasTmux,
  hasWezTerm,
}: TerminalBrowserEnvironment) {
  const result = (level: "split" | "unknown" | "unsupported" | "display", reason: string) => ({
    level,
    reason,
    split: level === "split",
  })
  if (platform === "win32") return result("unsupported", "windows")
  if (!isEscapeCapable({ isTTY: tty }, env)) return result("unsupported", "noTty")
  if (env.SSH_CONNECTION || env.SSH_TTY || env.SSH_CLIENT) return result("unknown", "remote")
  if (inTmux(env)) {
    if (!hasTmux || !env.TMUX_PANE || !env.TMUX) return result("unknown", "tmuxPane")
    return supportsPreviewAutomation(version)
      ? result("split", "tmux")
      : result("unknown", "version")
  }
  if (isItermTerminal(env)) {
    if (platform !== "darwin" || !env.ITERM_SESSION_ID) return result("unknown", "itermSession")
    return supportsPreviewAutomation(version)
      ? result("split", "iterm")
      : result("unknown", "version")
  }
  if (isGhosttyTerminal(env)) {
    if (platform !== "darwin") return result("display", "ghosttyLinux")
    if (!env.TERM_PROGRAM_VERSION) return result("unknown", "ghosttyVersion")
    return atLeast(env.TERM_PROGRAM_VERSION, "1.3.0")
      ? result("split", "ghostty")
      : result("display", "ghosttyVersion")
  }
  if (isWeztermTerminal(env) || env.WEZTERM_PANE)
    return result(hasWezTerm && env.WEZTERM_PANE ? "split" : "unknown", "wezterm")
  if (isKittyTerminal(env)) return result(env.KITTY_WINDOW_ID ? "split" : "unknown", "kitty")
  if (env.TERM_PROGRAM === "vscode") return result("display", "vscode")
  if (env.TERM_PROGRAM === "Apple_Terminal") return result("unsupported", "apple")
  return result("unknown", env.WSL_DISTRO_NAME ? "wsl" : "unknown")
}
