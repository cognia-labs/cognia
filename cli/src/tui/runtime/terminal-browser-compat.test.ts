import { terminalBrowserCompatibility } from "./terminal-browser-compat"

const check = (
  env: Record<string, string>,
  version = "0.19.0",
  platform: NodeJS.Platform = "darwin",
  tty = true
) => terminalBrowserCompatibility({ env, version, platform, tty, hasWezTerm: true, hasTmux: true })

it("checks platform, version, TTY and pane access separately from graphics", () => {
  expect(check({ TERM_PROGRAM: "iTerm.app", ITERM_SESSION_ID: "w1t0p0:ab" }).split).toBe(true)
  expect(check({ TERM_PROGRAM: "iTerm.app", ITERM_SESSION_ID: "w1t0p0:ab" }, "0.13.4").split).toBe(
    false
  )
  expect(check({ TERM_PROGRAM: "iTerm.app" }).split).toBe(false)
  expect(check({ TERM_PROGRAM: "ghostty", TERM_PROGRAM_VERSION: "1.3.0" }).split).toBe(true)
  expect(check({ TERM_PROGRAM: "ghostty", TERM_PROGRAM_VERSION: "1.2.9" }).split).toBe(false)
  expect(
    check({ TERM_PROGRAM: "ghostty", TERM_PROGRAM_VERSION: "1.3.0" }, "0.19.0", "linux").split
  ).toBe(false)
  expect(check({ TERM_PROGRAM: "WezTerm", WEZTERM_PANE: "3" }).split).toBe(true)
  expect(check({ TERM_PROGRAM: "WezTerm" }).split).toBe(false)
  expect(check({ KITTY_WINDOW_ID: "3" }).split).toBe(true)
  expect(check({ TMUX: "x", TMUX_PANE: "%5" }).split).toBe(true)
  expect(check({ TMUX: "x", TMUX_PANE: "%5" }, "0.13.4").split).toBe(false)
  expect(check({ TERM_PROGRAM: "vscode" }).level).toBe("display")
  expect(check({ TERM_PROGRAM: "Apple_Terminal" }).level).toBe("unsupported")
  expect(check({ KITTY_WINDOW_ID: "3" }, "0.19.0", "win32").level).toBe("unsupported")
  expect(
    check({ WSL_DISTRO_NAME: "ubuntu", TERM_PROGRAM: "vscode" }, "0.19.0", "linux").level
  ).toBe("display")
  expect(check({ KITTY_WINDOW_ID: "3", SSH_CONNECTION: "host" }).level).toBe("unknown")
  expect(check({ KITTY_WINDOW_ID: "3" }, "0.19.0", "linux", false).split).toBe(false)
  expect(check({ TERM: "dumb" }).split).toBe(false)
  expect(check({}).level).toBe("unknown")
})
