/** @jest-environment jsdom */
import { useEffect } from "react"
import { act, renderHook } from "@testing-library/react"

import {
  APPEND_TICK_DELAY_FACTOR,
  revealStep,
  shouldResetReveal,
  snapForward,
  usePacedReveal,
} from "./use-paced-reveal"

describe("snapForward", () => {
  it.each(["😀", "👩‍💻", "e\u0301", "🇨🇳"])("reveals the whole %s cluster", (cluster) => {
    expect(snapForward(cluster + "abcd", 1)).toBe(cluster.length)
  })

  it("stops just after the next boundary within the lookahead", () => {
    // "hello world" — from index 2, the next boundary is the space at index 5.
    expect(snapForward("hello world", 2)).toBe(6)
  })

  it("clamps at the end of the text", () => {
    expect(snapForward("hi", 5)).toBe(2)
  })

  it("returns n unchanged when no boundary is within the lookahead window", () => {
    // A long unbroken token reveals atomically rather than mid-token.
    expect(snapForward("abcdefghijklmnop", 0, 8)).toBe(0)
  })

  it("snaps on punctuation as well as whitespace", () => {
    expect(snapForward("end. next", 0)).toBe(4)
  })
})

describe("usePacedReveal", () => {
  it("returns the whole target immediately when disabled", () => {
    const { result } = renderHook(() => usePacedReveal("full text", false))
    expect(result.current).toBe("full text")
  })

  it("reveals progressively while enabled, then catches up", () => {
    jest.useFakeTimers()
    try {
      const target = "one two three four five"
      const { result } = renderHook(() => usePacedReveal(target, true, { paceMs: 24 }))
      // Starts empty.
      expect(result.current).toBe("")
      // Advance several ticks; the revealed text is always a growing prefix.
      let prevLen = 0
      for (let i = 0; i < 30; i++) {
        act(() => {
          jest.advanceTimersByTime(24)
        })
        expect(target.startsWith(result.current)).toBe(true)
        expect(result.current.length).toBeGreaterThanOrEqual(prevLen)
        prevLen = result.current.length
      }
      // Eventually fully revealed.
      expect(result.current).toBe(target)
    } finally {
      jest.useRealTimers()
    }
  })
})

describe("shouldResetReveal", () => {
  it("continues while the stream only appends", () => {
    expect(shouldResetReveal("Hello", "Hello world")).toBe(false)
    expect(shouldResetReveal("", "Hello")).toBe(false)
  })

  it("restarts when the next text is shorter — a new, briefer turn", () => {
    expect(shouldResetReveal("A long first answer", "Ok")).toBe(true)
  })

  it("restarts when the text was rewritten in place rather than extended", () => {
    expect(shouldResetReveal("Hello", "Goodbye there")).toBe(true)
  })

  it("continues on an identical target (an idle re-render)", () => {
    expect(shouldResetReveal("Hello", "Hello")).toBe(false)
  })
})

describe("usePacedReveal — turn identity", () => {
  /** Run the reveal to completion for the current target. */
  const settle = () => {
    for (let i = 0; i < 60; i++) act(() => void jest.advanceTimersByTime(24))
  }

  beforeEach(() => jest.useFakeTimers())
  afterEach(() => jest.useRealTimers())

  it("restarts a SHORT next turn instead of showing it whole", () => {
    const long = "a fairly long first answer that streams for a while"
    const { result, rerender } = renderHook(
      ({ text, epoch }: { text: string; epoch: number }) => usePacedReveal(text, true, { epoch }),
      { initialProps: { text: long, epoch: 1 } }
    )
    settle()
    expect(result.current).toBe(long)

    // The old hook kept only a character count, so this short second turn
    // appeared complete on its first frame.
    rerender({ text: "Ok.", epoch: 2 })
    expect(result.current).toBe("")
    settle()
    expect(result.current).toBe("Ok.")
  })

  it("keeps revealing across appends within one turn", () => {
    const { result, rerender } = renderHook(
      ({ text }: { text: string }) => usePacedReveal(text, true, { epoch: 1 }),
      { initialProps: { text: "hello " } }
    )
    settle()
    expect(result.current).toBe("hello ")
    rerender({ text: "hello world" })
    // An append continues rather than restarting — no flicker back to empty —
    // and the render that delivers it already shows its first step.
    expect(result.current.startsWith("hello ")).toBe(true)
    expect(result.current.length).toBeGreaterThan("hello ".length)
    settle()
    expect(result.current).toBe("hello world")
  })

  it("restarts when the stream was rewritten in place, without an epoch change", () => {
    const { result, rerender } = renderHook(
      ({ text }: { text: string }) => usePacedReveal(text, true, { epoch: 1 }),
      { initialProps: { text: "first answer" } }
    )
    settle()
    rerender({ text: "different answer entirely" })
    expect(result.current).toBe("")
    settle()
    expect(result.current).toBe("different answer entirely")
  })

  it("shows an aborted turn's remaining text rather than freezing mid-reveal", () => {
    const { result, rerender } = renderHook(
      ({ text, enabled }: { text: string; enabled: boolean }) =>
        usePacedReveal(text, enabled, { epoch: 1 }),
      { initialProps: { text: "partial answer", enabled: true } }
    )
    act(() => void jest.advanceTimersByTime(24))
    // The turn aborts and the surface stops pacing: the whole text is shown.
    rerender({ text: "partial answer", enabled: false })
    expect(result.current).toBe("partial answer")
  })
})

describe("usePacedReveal — live append latency", () => {
  beforeEach(() => jest.useFakeTimers())
  afterEach(() => jest.useRealTimers())

  it("keeps receiving text visible within a bounded live backlog", () => {
    const { result, rerender } = renderHook(
      ({ text }: { text: string }) => usePacedReveal(text, true),
      { initialProps: { text: "" } }
    )
    let target = ""
    for (let i = 0; i < 60; i++) {
      target += `UI${String(i).padStart(4, "0")} ${"x".repeat(24)}\n\n`
      rerender({ text: target })
      act(() => jest.advanceTimersByTime(50))
      expect(target.startsWith(result.current)).toBe(true)
      if (i >= 8) expect(target.length - result.current.length).toBeLessThanOrEqual(132)
    }
    for (let i = 0; i < 30; i++) act(() => jest.advanceTimersByTime(24))
    expect(result.current).toBe(target)
  })

  it("does not starve reveal when appends arrive faster than the reveal cadence", () => {
    const { result, rerender } = renderHook(
      ({ text }: { text: string }) => usePacedReveal(text, true),
      { initialProps: { text: "" } }
    )
    let target = ""
    for (let i = 0; i < 40; i++) {
      target += "word "
      rerender({ text: target })
      act(() => jest.advanceTimersByTime(10))
    }
    expect(result.current.length).toBeGreaterThan(100)
  })
})

it("reschedules an identical next turn when its epoch changes before the first tick", () => {
  jest.useFakeTimers()
  try {
    const { result, rerender } = renderHook(
      ({ epoch }: { epoch: number }) => usePacedReveal("same reply", true, { epoch }),
      { initialProps: { epoch: 1 } }
    )
    rerender({ epoch: 2 })
    for (let i = 0; i < 30; i++) act(() => jest.advanceTimersByTime(24))
    expect(result.current).toBe("same reply")
  } finally {
    jest.useRealTimers()
  }
})

describe("revealStep", () => {
  it("reveals a quarter of what is left, snapped to a word boundary", () => {
    const text = "alpha beta gamma delta epsilon zeta"
    // 35 left → a step of 9 lands inside "beta", which snaps past its space.
    expect(revealStep(text, 0)).toBe("alpha beta ".length)
  })

  it("reveals at least one character and stays put once caught up", () => {
    expect(revealStep("ab", 1)).toBe(2)
    expect(revealStep("done", 4)).toBe(4)
  })
})

describe("usePacedReveal — one frame per streamed delta", () => {
  beforeEach(() => jest.useFakeTimers())
  afterEach(() => jest.useRealTimers())

  /** The hook plus a commit counter: Ink draws a frame for every commit. */
  const mount = (text = "") => {
    const commits = { count: 0 }
    const hook = renderHook(
      ({ text }: { text: string }) => {
        const shown = usePacedReveal(text, true, { paceMs: 33, epoch: 1 })
        useEffect(() => {
          commits.count++
        })
        return shown
      },
      { initialProps: { text } }
    )
    return { ...hook, commits }
  }

  it("draws each delta in the commit that delivers it", () => {
    const { result, rerender } = mount()
    let target = ""
    for (let i = 0; i < 12; i++) {
      const before = result.current
      target += `item ${i} with a few words\n`
      rerender({ text: target })
      expect(target.startsWith(result.current)).toBe(true)
      expect(result.current.length).toBeGreaterThan(before.length)
      act(() => void jest.advanceTimersByTime(33))
    }
  })

  it("ticks only when no delta arrives for longer than a stream frame", () => {
    const { result, rerender, commits } = mount()
    let target = ""
    const start = commits.count
    for (let i = 0; i < 20; i++) {
      target += "word ".repeat(6)
      rerender({ text: target })
      act(() => void jest.advanceTimersByTime(33))
    }
    // One commit per delta: no tick landed between two of them.
    expect(commits.count - start).toBe(20)
    expect(result.current.length).toBeLessThan(target.length)
    // The stream stalls: the reveal waits out the append delay, then ticks on
    // its own until it has caught up.
    const stalled = commits.count
    act(() => void jest.advanceTimersByTime(33 * APPEND_TICK_DELAY_FACTOR - 33 - 1))
    expect(commits.count).toBe(stalled)
    act(() => void jest.advanceTimersByTime(1))
    expect(commits.count).toBe(stalled + 1)
    for (let i = 0; i < 40; i++) act(() => void jest.advanceTimersByTime(33))
    expect(result.current).toBe(target)
  })
})
