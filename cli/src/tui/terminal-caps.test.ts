/** @jest-environment node */
import {
  isEscapeCapable,
  isGhosttyTerminal,
  isItermTerminal,
  isKittyTerminal,
  isWeztermTerminal,
  isWindowsTerminal,
} from "./terminal-caps"

describe("isEscapeCapable", () => {
  it("is true for a TTY with a non-dumb TERM", () => {
    expect(isEscapeCapable({ isTTY: true }, { TERM: "xterm-256color" })).toBe(true)
    expect(isEscapeCapable({ isTTY: true }, {})).toBe(true)
  })

  it("is false for non-TTY streams or TERM=dumb", () => {
    expect(isEscapeCapable({ isTTY: false }, { TERM: "xterm-256color" })).toBe(false)
    expect(isEscapeCapable({}, { TERM: "xterm-256color" })).toBe(false)
    expect(isEscapeCapable({ isTTY: true }, { TERM: "dumb" })).toBe(false)
  })
})

describe("terminal emulator detectors", () => {
  it("detects Kitty via KITTY_WINDOW_ID or TERM", () => {
    expect(isKittyTerminal({ KITTY_WINDOW_ID: "1" })).toBe(true)
    expect(isKittyTerminal({ TERM: "xterm-kitty" })).toBe(true)
    expect(isKittyTerminal({ TERM: "XTERM-KITTY" })).toBe(true)
    expect(isKittyTerminal({ TERM: "xterm-256color" })).toBe(false)
    expect(isKittyTerminal({})).toBe(false)
  })

  it("detects Ghostty via GHOSTTY_RESOURCES_DIR, TERM_PROGRAM, or TERM", () => {
    expect(isGhosttyTerminal({ GHOSTTY_RESOURCES_DIR: "/Applications/Ghostty" })).toBe(true)
    expect(isGhosttyTerminal({ TERM_PROGRAM: "ghostty" })).toBe(true)
    expect(isGhosttyTerminal({ TERM_PROGRAM: "Ghostty" })).toBe(true)
    expect(isGhosttyTerminal({ TERM: "xterm-ghostty" })).toBe(true)
    expect(isGhosttyTerminal({ TERM: "xterm-256color" })).toBe(false)
    expect(isGhosttyTerminal({})).toBe(false)
  })

  it("detects iTerm2 case-insensitively", () => {
    expect(isItermTerminal({ TERM_PROGRAM: "iTerm.app" })).toBe(true)
    expect(isItermTerminal({ TERM_PROGRAM: "ITERM.APP" })).toBe(true)
    expect(isItermTerminal({ TERM_PROGRAM: "WezTerm" })).toBe(false)
    expect(isItermTerminal({})).toBe(false)
  })

  it("detects WezTerm case-insensitively", () => {
    expect(isWeztermTerminal({ TERM_PROGRAM: "WezTerm" })).toBe(true)
    expect(isWeztermTerminal({ TERM_PROGRAM: "wezterm" })).toBe(true)
    expect(isWeztermTerminal({ TERM_PROGRAM: "iTerm.app" })).toBe(false)
    expect(isWeztermTerminal({})).toBe(false)
  })

  it("detects Windows Terminal via WT_SESSION", () => {
    expect(isWindowsTerminal({ WT_SESSION: "guid-123" })).toBe(true)
    expect(isWindowsTerminal({ WT_SESSION: "" })).toBe(false)
    expect(isWindowsTerminal({})).toBe(false)
  })
})
