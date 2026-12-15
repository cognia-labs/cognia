import { buildNotificationSequence, emitDesktopNotification } from "./notify-desktop"
import type { TitleStream, TitleEnv } from "./terminal-title"

const ESC = "\x1b"
const BEL = "\x07"

describe("buildNotificationSequence", () => {
  it("emits a SINGLE protocol per terminal (OSC 99 Kitty, OSC 9 iTerm/WezTerm/Ghostty/WT, OSC 777 VTE, P09)", () => {
    const kitty = buildNotificationSequence("cognia", "Response ready", { KITTY_WINDOW_ID: "1" })
    expect(kitty).toContain(`${ESC}]99;i=1:d=0:p=title;cognia${ESC}\\`)
    expect(kitty).toContain(`${ESC}]99;i=1:d=1:p=body;Response ready${ESC}\\`)
    expect(kitty).not.toContain(`${ESC}]9;`)
    expect(kitty).not.toContain(`${ESC}]777;`)

    const ghostty = buildNotificationSequence("cognia", "Response ready", {
      TERM_PROGRAM: "ghostty",
    })
    expect(ghostty).toBe(`${ESC}]9;cognia: Response ready${BEL}`)
    expect(ghostty).not.toContain(`${ESC}]777;`)

    const wezterm = buildNotificationSequence("cognia", "Response ready", {
      TERM_PROGRAM: "WezTerm",
    })
    expect(wezterm).toBe(`${ESC}]9;cognia: Response ready${BEL}`)

    const iterm = buildNotificationSequence("cognia", "Response ready", {
      TERM_PROGRAM: "iTerm.app",
    })
    expect(iterm).toBe(`${ESC}]9;cognia: Response ready${BEL}`)

    const xterm = buildNotificationSequence("cognia", "Response ready", { TERM: "xterm" })
    expect(xterm).toBe(`${ESC}]777;notify;cognia;Response ready${ESC}\\`)
    expect(xterm).not.toContain(`${ESC}]9;`)
  })

  it("omits the body separator in OSC 9 when there is no body", () => {
    const seq = buildNotificationSequence("cognia", "", { TERM_PROGRAM: "iTerm.app" })
    expect(seq).toBe(`${ESC}]9;cognia${BEL}`)
    expect(seq).not.toContain("cognia: ")
  })

  it("falls back to 'cognia' when the title is empty", () => {
    expect(buildNotificationSequence("", "", { TERM_PROGRAM: "iTerm.app" })).toBe(
      `${ESC}]9;cognia${BEL}`
    )
    expect(buildNotificationSequence("", "", { TERM: "xterm" })).toBe(
      `${ESC}]777;notify;cognia;${ESC}\\`
    )
  })

  it("strips control bytes from title and body", () => {
    const seq = buildNotificationSequence(`a${ESC}b`, `x${BEL}y`, { TERM: "xterm" })
    expect(seq).toContain("a b")
    expect(seq).toContain("x y")
  })

  it("wraps in tmux DCS passthrough under tmux and screen DCS under GNU screen (P09)", () => {
    const seq = buildNotificationSequence("cognia", "done", {
      TMUX: "/tmp/tmux-1000/default,1,0",
      TERM_PROGRAM: "iTerm.app",
    })
    expect(seq.startsWith(`${ESC}Ptmux;`)).toBe(true)
    expect(seq.endsWith(`${ESC}\\`)).toBe(true)
    expect(seq).toContain(`${ESC}${ESC}]9;`)

    const scr = buildNotificationSequence("cognia", "done", { STY: "1234.pts-0" })
    expect(scr.startsWith(`${ESC}P${ESC}]777;`)).toBe(true)
    expect(scr.endsWith(`${ESC}\\`)).toBe(true)
  })

  it("detects tmux via a tmux-* TERM as well as $TMUX", () => {
    expect(buildNotificationSequence("c", "", { TERM: "tmux-256color" })).toContain(`${ESC}Ptmux;`)
  })

  it("emits the plain (non-tmux) form with an empty env", () => {
    const seq = buildNotificationSequence("c", "", {})
    expect(seq).not.toContain(`${ESC}Ptmux;`)
    expect(seq).toBe(`${ESC}]777;notify;c;${ESC}\\`)
  })
})

describe("emitDesktopNotification", () => {
  function sink(isTTY: boolean): { out: TitleStream; writes: string[] } {
    const writes: string[] = []
    return { out: { isTTY, write: (s: string) => writes.push(s) }, writes }
  }

  it("writes the sequence on a real TTY", () => {
    const { out, writes } = sink(true)
    emitDesktopNotification("cognia", "ready", out, { TERM_PROGRAM: "iTerm.app" } as TitleEnv)
    expect(writes).toHaveLength(1)
    expect(writes[0]).toBe(`${ESC}]9;cognia: ready${BEL}`)
  })

  it("no-ops on a non-TTY sink", () => {
    const { out, writes } = sink(false)
    emitDesktopNotification("cognia", "ready", out, { TERM: "xterm" } as TitleEnv)
    expect(writes).toHaveLength(0)
  })

  it("no-ops on a dumb terminal", () => {
    const { out, writes } = sink(true)
    emitDesktopNotification("cognia", "ready", out, { TERM: "dumb" } as TitleEnv)
    expect(writes).toHaveLength(0)
  })
})
