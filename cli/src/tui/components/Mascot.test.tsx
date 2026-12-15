import React from "react"
import { act, render } from "@testing-library/react"

import { Mascot } from "./Mascot"
import { mascotView } from "../mascot/mascot"
import { animationClock } from "../render/animation-clock"
import { RenderPrefsProvider } from "../render/context"
import { RENDER_DEFAULTS } from "../../config/schema"

describe("Mascot", () => {
  it("renders nothing when disabled", () => {
    const { container } = render(<Mascot mood="working" style="clawd" enabled={false} />)
    expect(container.textContent ?? "").toBe("")
  })

  it("renders the idle creature (static, no word besides zzz)", () => {
    const { container } = render(<Mascot mood="idle" style="clawd" enabled />)
    const text = container.textContent ?? ""
    expect(text).toContain(mascotView("clawd", "idle", 0).creature)
    expect(text).toContain("zzz")
  })

  it("renders the working creature + a gerund word", () => {
    const { container } = render(<Mascot mood="working" style="clawd" enabled />)
    const text = container.textContent ?? ""
    expect(text).toContain(mascotView("clawd", "working", 0).creature)
    expect(text).toContain("working")
  })

  it("honors the chosen style", () => {
    const { container } = render(<Mascot mood="idle" style="robot" enabled />)
    expect(container.textContent ?? "").toContain(mascotView("robot", "idle", 0).creature)
  })

  it("animates via the shared animationClock and allocates no timer when idle, disabled, or screenReader", () => {
    jest.useFakeTimers()
    try {
      const idle = render(<Mascot mood="idle" style="clawd" enabled />)
      expect(animationClock.timerCount).toBe(0)
      idle.unmount()

      const sr = render(
        <RenderPrefsProvider prefs={RENDER_DEFAULTS} screenReader>
          <Mascot mood="working" style="clawd" enabled />
        </RenderPrefsProvider>
      )
      expect(animationClock.timerCount).toBe(0)
      sr.unmount()

      const a = render(<Mascot mood="working" style="clawd" enabled />)
      const b = render(<Mascot mood="thinking" style="cat" enabled />)
      // Both animated mascots share the single 420ms channel on animationClock.
      expect(animationClock.timerCount).toBe(1)
      act(() => void jest.advanceTimersByTime(420))
      expect(a.container.textContent).toContain(mascotView("clawd", "working", 1).word)
      expect(b.container.textContent).toContain(mascotView("cat", "thinking", 1).word)
      a.unmount()
      b.unmount()
      expect(animationClock.timerCount).toBe(0)
    } finally {
      animationClock.stopAll()
      jest.useRealTimers()
    }
  })
})
