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

it("gives touches precedence, coalesces repeats and discards expired pending actions", () => {
  const store = usePetStore.getState()
  store.enqueueOneShot("wave", "unread")
  store.enqueueOneShot("petted")
  store.enqueueOneShot("petted")
  store.enqueueOneShot("wave", "unread")
  expect(usePetStore.getState().oneShotQueue.map((item) => item.name)).toEqual(["petted"])
  jest.useFakeTimers()
  try {
    store.enqueueOneShot("happy")
    jest.advanceTimersByTime(1200)
    expect(store.dequeueOneShot()).toBe("petted")
    expect(store.dequeueOneShot()).toBeUndefined()
  } finally {
    jest.useRealTimers()
  }
})

it("keeps touches on activity updates and drops them when the subject changes", () => {
  const store = usePetStore.getState()
  store.setFigure({ ...figure, characterId: "a" })
  store.enqueueOneShot("love")
  store.setFigure({ ...figure, characterId: "a", activity: "working" })
  expect(usePetStore.getState().oneShotQueue).toHaveLength(1)
  store.setFigure({ ...figure, characterId: "b" })
  expect(usePetStore.getState().oneShotQueue).toEqual([])
  store.enqueueOneShot("love")
  store.setFigure({
    ...figure,
    characterId: "b",
    look: { ...figure.look, selection: { skinId: "media", packId: "pack" } },
  })
  expect(usePetStore.getState().oneShotQueue).toEqual([])
})
