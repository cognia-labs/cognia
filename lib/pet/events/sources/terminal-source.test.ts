import { anyTerminalRunning, wireTerminalSource } from "./terminal-source"
import { useTerminalStore } from "@/stores/terminal/terminal-store"
import type { PetEvent } from "@cognia/plugin-contract/types/pet/index"

function session(
  status: string,
  extra: { exitCode?: number | null; commands?: Array<{ exitCode?: number | null }> } = {}
) {
  return { status, ...extra } as never
}

beforeEach(() => {
  useTerminalStore.setState({ sessions: {} })
})

describe("anyTerminalRunning", () => {
  it("is true when any session is running", () => {
    useTerminalStore.setState({ sessions: { a: session("idle"), b: session("running") } })
    expect(anyTerminalRunning()).toBe(true)
    useTerminalStore.setState({ sessions: { a: session("idle"), b: session("exited") } })
    expect(anyTerminalRunning()).toBe(false)
  })
})

describe("wireTerminalSource", () => {
  it("emits thinking when a command starts and success (1 XP) on exit code 0", () => {
    const events: PetEvent[] = []
    const off = wireTerminalSource((e) => events.push({ ...e, at: 0 }))
    useTerminalStore.setState({ sessions: { a: session("running") } })
    useTerminalStore.setState({ sessions: { a: session("exited", { exitCode: 0 }) } })
    off()
    expect(events.map((e) => e.kind)).toEqual(["thinking", "success"])
    expect(events[1]).toMatchObject({
      source: "terminal",
      xp: 1,
      meta: { sessionId: "a", exitCode: 0 },
    })
  })

  it("emits error with 0 XP when terminal exits or completes a command with non-zero code, and idle on kill (F47)", () => {
    const events: PetEvent[] = []
    const off = wireTerminalSource((e) => events.push({ ...e, at: 0 }))

    // Non-zero shell exit code 1.
    useTerminalStore.setState({ sessions: { t1: session("running") } })
    useTerminalStore.setState({ sessions: { t1: session("exited", { exitCode: 1 }) } })

    // Non-zero command exit returning to idle.
    useTerminalStore.setState({ sessions: { t2: session("running") } })
    useTerminalStore.setState({
      sessions: { t2: session("idle", { commands: [{ exitCode: 2 }] }) },
    })

    // Killed/interrupted shell (exitCode: null).
    useTerminalStore.setState({ sessions: { t3: session("running") } })
    useTerminalStore.setState({ sessions: { t3: session("exited", { exitCode: null }) } })
    off()

    expect(events.map((e) => [e.kind, e.xp, e.meta])).toEqual([
      ["thinking", 0, { sessionId: "t1" }],
      ["error", 0, { sessionId: "t1", exitCode: 1 }],
      ["thinking", 0, { sessionId: "t2" }],
      ["error", 0, { sessionId: "t2", exitCode: 2 }],
      ["thinking", 0, { sessionId: "t3" }],
      ["idle", 0, { sessionId: "t3" }],
    ])
  })

  it("immediately projects an already-running terminal session at wire time (F33)", () => {
    useTerminalStore.setState({ sessions: { live: session("running") } })
    const events: PetEvent[] = []
    const off = wireTerminalSource((e) => events.push({ ...e, at: 0 }))
    off()
    expect(events).toEqual([
      expect.objectContaining({
        source: "terminal",
        kind: "thinking",
        xp: 0,
        meta: { sessionId: "live" },
      }),
    ])
  })
})
