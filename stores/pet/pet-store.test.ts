import { generateBones } from "@/lib/pet/bones/generate"
import { usePetStore } from "./pet-store"

const figure = {
  look: { bones: generateBones("acct"), selection: { skinId: "svg" as const } },
  dndUntil: null,
  activity: "idle" as const,
  unread: { count: 0, reply: null },
}

beforeEach(() => usePetStore.getState().reset())

describe("pet store", () => {
  it("keeps the figure the main window sent, and skips a repeat", () => {
    const states: unknown[] = []
    const unsubscribe = usePetStore.subscribe((state) => states.push(state.figure))
    usePetStore.getState().setFigure(figure)
    usePetStore.getState().setFigure(figure)
    unsubscribe()
    expect(usePetStore.getState().figure).toBe(figure)
    expect(states).toHaveLength(1)
  })

  it("plays one-shots oldest first", () => {
    const store = usePetStore.getState()
    store.enqueueOneShot("petted")
    store.enqueueOneShot("land")
    expect(usePetStore.getState().dequeueOneShot()).toBe("petted")
    expect(usePetStore.getState().dequeueOneShot()).toBe("land")
    expect(usePetStore.getState().dequeueOneShot()).toBeUndefined()
  })

  it("resets to nothing to draw", () => {
    usePetStore.getState().setFigure(figure)
    usePetStore.getState().enqueueOneShot("love")
    usePetStore.getState().reset()
    expect(usePetStore.getState()).toMatchObject({ figure: null, oneShotQueue: [] })
  })
})
