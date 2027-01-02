import { renderHook } from "@testing-library/react"
import { generateBones } from "@/lib/pet/bones/generate"
import type { PetFigureActivity } from "@/lib/pet/figure/activity"
import type { PetFigureSnapshot } from "@/lib/pet/figure/bridge"
import { usePetStore } from "@/stores/pet/pet-store"
import { usePetFigureExpression } from "./use-pet-figure-expression"

function snapshot(unread: number, activity: PetFigureActivity = "idle"): PetFigureSnapshot {
  return {
    look: { bones: generateBones("acct"), selection: { skinId: "svg" } },
    dndUntil: null,
    activity,
    unread: { count: unread, reply: unread > 0 ? { at: unread, text: `message ${unread}` } : null },
  }
}

const queue = () => usePetStore.getState().oneShotQueue.map((request) => request.name)

beforeEach(() => usePetStore.getState().reset())

describe("usePetFigureExpression", () => {
  it("draws the conversation's activity", () => {
    const { result, rerender } = renderHook(
      ({ figure, dnd }) => usePetFigureExpression(figure, dnd, true),
      { initialProps: { figure: snapshot(0, "thinking") as PetFigureSnapshot | null, dnd: false } }
    )
    expect(result.current).toEqual({ state: "thinking", speaking: false })
    rerender({ figure: snapshot(0, "speaking"), dnd: false })
    expect(result.current).toEqual({ state: "idle", speaking: true })
    rerender({ figure: snapshot(0, "speaking"), dnd: true })
    expect(result.current).toEqual({ state: "sleeping", speaking: false })
    rerender({ figure: null, dnd: false })
    expect(result.current).toEqual({ state: "idle", speaking: false })
  })

  it("waves when a new unread message arrives, not at the ones it connected to", () => {
    const { rerender } = renderHook(({ figure }) => usePetFigureExpression(figure, false, true), {
      initialProps: { figure: snapshot(2) as PetFigureSnapshot | null },
    })
    expect(queue()).toEqual([])
    rerender({ figure: snapshot(3) })
    expect(queue()).toEqual(["wave"])
    // The same count again, or fewer once read: no wave.
    rerender({ figure: { ...snapshot(3), activity: "thinking" } })
    rerender({ figure: snapshot(0) })
    expect(queue()).toEqual(["wave"])
    rerender({ figure: snapshot(1) })
    expect(queue()).toEqual(["wave"])
    expect(usePetStore.getState().oneShotQueue[0].source).toBe("unread")
  })

  it("compares against the first snapshot again after the figure loses its snapshot", () => {
    const { rerender } = renderHook(({ figure }) => usePetFigureExpression(figure, false, true), {
      initialProps: { figure: snapshot(1) as PetFigureSnapshot | null },
    })
    rerender({ figure: null })
    rerender({ figure: snapshot(4) })
    expect(queue()).toEqual([])
  })

  it("advances the unread count while waving is unavailable without replaying it later", () => {
    const { rerender } = renderHook(
      ({ count, canWave }) => usePetFigureExpression(snapshot(count), false, canWave),
      { initialProps: { count: 0, canWave: false } }
    )
    rerender({ count: 1, canWave: false })
    rerender({ count: 1, canWave: true })
    expect(queue()).toEqual([])
    rerender({ count: 2, canWave: true })
    expect(queue()).toEqual(["wave"])
  })

  it("holds the wave back under do not disturb", () => {
    const { rerender } = renderHook(
      ({ figure, dnd }) => usePetFigureExpression(figure, dnd, true),
      {
        initialProps: { figure: snapshot(0) as PetFigureSnapshot | null, dnd: true },
      }
    )
    rerender({ figure: snapshot(2), dnd: true })
    expect(queue()).toEqual([])
    // Ending do not disturb does not replay what arrived during it.
    rerender({ figure: snapshot(2), dnd: false })
    expect(queue()).toEqual([])
  })
})
