/** @jest-environment node */
import type { TerminalEnv } from "./terminal-caps"
import {
  inMultiplexer,
  inScreen,
  inTmux,
  wrapForMultiplexer,
  wrapScreenPassthrough,
  wrapTmuxPassthrough,
} from "./multiplexer"

describe("multiplexer DCS passthrough", () => {
  it("accepts a sparse terminal environment and prioritizes tmux over an inherited STY", () => {
    const env: TerminalEnv = { TERM: "tmux-256color", STY: "123.pts", TMUX: undefined }
    expect(inTmux(env)).toBe(true)
    expect(inScreen(env)).toBe(false)
    expect(inMultiplexer(env)).toBe(true)
    expect(wrapForMultiplexer("text", env)).toBe(wrapTmuxPassthrough("text"))
  })

  it("detects tmux from TMUX env or TERM=tmux*", () => {
    expect(inTmux({ TMUX: "/tmp/tmux-1000/default,1,0" })).toBe(true)
    expect(inTmux({ TERM: "tmux-256color" })).toBe(true)
    expect(inTmux({ TERM: "xterm-256color" })).toBe(false)
  })

  it("detects GNU screen via STY only when not inside tmux", () => {
    expect(inScreen({ STY: "1234.pts-0.host" })).toBe(true)
    expect(inScreen({ STY: "1234.pts-0.host", TMUX: "/tmp/t" })).toBe(false)
  })

  it("detects any multiplexer via tmux, screen, or TERM=screen*", () => {
    expect(inMultiplexer({ TMUX: "/tmp/t" })).toBe(true)
    expect(inMultiplexer({ TERM: "tmux-256color" })).toBe(true)
    expect(inMultiplexer({ STY: "123.pts" })).toBe(true)
    expect(inMultiplexer({ TERM: "screen.linux" })).toBe(true)
    expect(inMultiplexer({ TERM: "xterm-256color" })).toBe(false)
  })

  it("wraps escapes for tmux (doubling ESC), GNU screen, or returns raw", () => {
    const seq = "\x1b]52;c;aGVsbG8=\x07"
    expect(wrapTmuxPassthrough(seq)).toBe("\x1bPtmux;\x1b\x1b]52;c;aGVsbG8=\x07\x1b\\")
    expect(wrapScreenPassthrough(seq)).toBe("\x1bP\x1b]52;c;aGVsbG8=\x07\x1b\\")
    expect(wrapForMultiplexer(seq, { TMUX: "1" })).toBe(wrapTmuxPassthrough(seq))
    expect(wrapForMultiplexer(seq, { TERM: "tmux-256color" })).toBe(wrapTmuxPassthrough(seq))
    expect(wrapForMultiplexer(seq, { STY: "123.pts" })).toBe(wrapScreenPassthrough(seq))
    expect(wrapForMultiplexer(seq, {})).toBe(seq)
  })
})
