import { usePetStore } from "./pet-store"
import { createDefaultProfile } from "@/lib/pet/defaults"
import { generateBones } from "@/lib/pet/bones/generate"

function reset() {
  usePetStore.setState({
    visualState: "idle",
    oneShotQueue: [],
    bubble: null,
    lastGrewStats: [],
    careAlert: null,
    interactionRefusal: null,
    profileSnapshot: null,
    taskList: null,
  })
}

beforeEach(reset)

describe("usePetStore", () => {
  it("keeps the main-window profile transient and can clear it on lock", () => {
    const snapshot = {
      profile: {
        ...createDefaultProfile("companion-mirror", 0),
        mirroredBones: generateBones("account"),
      },
      binding: null,
    }
    usePetStore.getState().setProfileSnapshot(snapshot)
    expect(usePetStore.getState().profileSnapshot).toEqual(snapshot)
    // Nothing in this store is persisted: no `persist` middleware at all.
    expect((usePetStore as unknown as { persist?: unknown }).persist).toBeUndefined()
    usePetStore.getState().setProfileSnapshot(null)
    expect(usePetStore.getState().profileSnapshot).toBeNull()
  })
  it("holds the mirrored task list transiently (F35)", () => {
    expect(usePetStore.getState().taskList).toBeNull()
    const list = {
      rows: [
        {
          id: "chat:s1",
          state: "running" as const,
          title: "Chat",
          at: 1,
          target: { source: "chat" as const, sessionId: "s1" },
        },
      ],
      total: 1,
    }
    usePetStore.getState().setTaskList(list)
    expect(usePetStore.getState().taskList).toBe(list)
    usePetStore.getState().setTaskList(null)
    expect(usePetStore.getState().taskList).toBeNull()
  })

  it("sets the visual state", () => {
    usePetStore.getState().setVisualState("thinking")
    expect(usePetStore.getState().visualState).toBe("thinking")
  })

  it("enqueues and dequeues one-shots FIFO", () => {
    const s = usePetStore.getState()
    s.enqueueOneShot("wave")
    s.enqueueOneShot("happy")
    expect(usePetStore.getState().oneShotQueue).toEqual(["wave", "happy"])
    expect(usePetStore.getState().dequeueOneShot()).toBe("wave")
    expect(usePetStore.getState().dequeueOneShot()).toBe("happy")
    expect(usePetStore.getState().dequeueOneShot()).toBeNull()
  })

  it("clears the one-shot queue", () => {
    usePetStore.getState().enqueueOneShot("fed")
    usePetStore.getState().clearOneShots()
    expect(usePetStore.getState().oneShotQueue).toEqual([])
  })

  it("sets and clears the bubble", () => {
    usePetStore.getState().setBubble({ text: "hi", origin: "template" })
    expect(usePetStore.getState().bubble).toEqual({ text: "hi", origin: "template" })
    usePetStore.getState().setBubble(null)
    expect(usePetStore.getState().bubble).toBeNull()
  })

  it("clearBubbleIfOwner only clears when the version and bubble reference match (F29)", () => {
    const first = { text: "same", origin: "template" as const }
    const second = { text: "same", origin: "llm" as const }
    usePetStore.getState().setBubble(first)
    const v1 = usePetStore.getState().bubbleVersion
    usePetStore.getState().setBubble(second)
    const v2 = usePetStore.getState().bubbleVersion

    usePetStore.getState().clearBubbleIfOwner(v1, first)
    expect(usePetStore.getState().bubble).toBe(second)

    usePetStore.getState().clearBubbleIfOwner(v2, second)
    expect(usePetStore.getState().bubble).toBeNull()
  })

  it("tracks the last grown stats", () => {
    usePetStore.getState().setLastGrewStats(["debugging", "wisdom"])
    expect(usePetStore.getState().lastGrewStats).toEqual(["debugging", "wisdom"])
  })

  it("sets and clears the care alert signal", () => {
    usePetStore.getState().setCareAlert({ at: 123, petName: "Pip" })
    expect(usePetStore.getState().careAlert).toEqual({ at: 123, petName: "Pip" })
    usePetStore.getState().setCareAlert(null)
    expect(usePetStore.getState().careAlert).toBeNull()
  })

  it("carries a refused interaction to the bubble hook", () => {
    // The cooldown deadline itself is no longer here: it was per-window and
    // reset on reload, so it now lives on the persisted profile row and the
    // controller enforces it. What passes through the store is the refusal.
    usePetStore.getState().setInteractionRefusal({
      kind: "fed",
      reason: "cooldown",
      readyAtMs: 2500,
      at: 1000,
    })
    expect(usePetStore.getState().interactionRefusal).toEqual({
      kind: "fed",
      reason: "cooldown",
      readyAtMs: 2500,
      at: 1000,
    })
    usePetStore.getState().setInteractionRefusal(null)
    expect(usePetStore.getState().interactionRefusal).toBeNull()
  })
})
