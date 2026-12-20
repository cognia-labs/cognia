import { generateBones } from "@/lib/pet/bones/generate"
import {
  decodePetFigureMessage,
  startFigureBridge,
  startMainFigureBridge,
  type BroadcastChannelLike,
  type PetFigureSnapshot,
} from "./bridge"

/** Two linked fake channels: what one posts, the other receives. */
function linkedChannels(): [
  BroadcastChannelLike & { closed: boolean },
  BroadcastChannelLike & { closed: boolean },
] {
  const make = () => ({
    onmessage: null as ((event: { data: unknown }) => void) | null,
    closed: false,
    peer: null as null | { onmessage: ((event: { data: unknown }) => void) | null },
    postMessage(message: unknown) {
      this.peer?.onmessage?.({ data: structuredClone(message) })
    },
    close() {
      this.closed = true
    },
  })
  const a = make()
  const b = make()
  a.peer = b
  b.peer = a
  return [a, b]
}

const snapshot: PetFigureSnapshot = {
  look: { bones: generateBones("acct"), selection: { skinId: "svg" } },
  dndUntil: 99,
}

describe("decodePetFigureMessage", () => {
  it("decodes every message kind", () => {
    expect(decodePetFigureMessage({ v: 1, t: "snapshot", snapshot })).toEqual({
      v: 1,
      t: "snapshot",
      snapshot,
    })
    expect(decodePetFigureMessage({ v: 1, t: "snapshot", snapshot: null })?.t).toBe("snapshot")
    expect(decodePetFigureMessage({ v: 1, t: "request-snapshot" })?.t).toBe("request-snapshot")
    expect(decodePetFigureMessage({ v: 1, t: "open-settings" })?.t).toBe("open-settings")
    expect(decodePetFigureMessage({ v: 1, t: "open-conversation" })).toEqual({
      v: 1,
      t: "open-conversation",
    })
    expect(decodePetFigureMessage({ v: 1, t: "dnd", action: "end" })).toEqual({
      v: 1,
      t: "dnd",
      action: "end",
    })
    expect(decodePetFigureMessage({ v: 1, t: "dnd", action: "start", durationMs: 5 })).toEqual({
      v: 1,
      t: "dnd",
      action: "start",
      durationMs: 5,
    })
  })

  it("refuses anything malformed", () => {
    expect(decodePetFigureMessage(null)).toBeNull()
    expect(decodePetFigureMessage({ v: 2, t: "open-settings" })).toBeNull()
    expect(decodePetFigureMessage({ v: 1, t: "interaction", kind: "fed" })).toBeNull()
    expect(decodePetFigureMessage({ v: 1, t: "dnd", action: "start", durationMs: -1 })).toBeNull()
    expect(
      decodePetFigureMessage({ v: 1, t: "snapshot", snapshot: { ...snapshot, dndUntil: "x" } })
    ).toBeNull()
    expect(
      decodePetFigureMessage({
        v: 1,
        t: "snapshot",
        snapshot: { ...snapshot, look: { ...snapshot.look, selection: { skinId: "gif" } } },
      })
    ).toBeNull()
  })
})

describe("figure bridge", () => {
  it("hands a late figure the current snapshot and relays its requests", () => {
    const [mainChannel, figureChannel] = linkedChannels()
    const onDnd = jest.fn()
    const onOpenConversation = jest.fn()
    const onOpenSettings = jest.fn()
    let current: PetFigureSnapshot | null = snapshot
    const main = startMainFigureBridge({
      channel: mainChannel,
      current: () => current,
      onDnd,
      onOpenConversation,
      onOpenSettings,
    })
    const received: Array<PetFigureSnapshot | null> = []
    const figure = startFigureBridge({
      channel: figureChannel,
      onSnapshot: (next) => received.push(next),
    })
    expect(received).toEqual([snapshot])

    current = { ...snapshot, dndUntil: null }
    main.publish(current)
    expect(received.at(-1)).toEqual(current)

    figure.requestDnd({ action: "start", durationMs: 1_800_000 })
    figure.requestDnd({ action: "end" })
    figure.openSettings()
    figure.openConversation()
    expect(onDnd.mock.calls).toEqual([
      [{ action: "start", durationMs: 1_800_000 }],
      [{ action: "end" }],
    ])
    expect(onOpenSettings).toHaveBeenCalledTimes(1)
    expect(onOpenConversation).toHaveBeenCalledTimes(1)

    main.dispose()
    expect(received.at(-1)).toBeNull()
    expect(mainChannel.closed).toBe(true)
    figure.dispose()
    expect(figureChannel.closed).toBe(true)
  })

  it("is inert without BroadcastChannel", () => {
    const original = globalThis.BroadcastChannel
    // @ts-expect-error simulate a runtime without the API
    delete globalThis.BroadcastChannel
    try {
      const main = startMainFigureBridge({
        current: () => snapshot,
        onDnd: jest.fn(),
        onOpenConversation: jest.fn(),
        onOpenSettings: jest.fn(),
      })
      expect(() => main.publish(null)).not.toThrow()
      main.dispose()
      const figure = startFigureBridge({ onSnapshot: jest.fn() })
      expect(() => figure.requestDnd({ action: "end" })).not.toThrow()
      expect(() => figure.openConversation()).not.toThrow()
      figure.dispose()
    } finally {
      if (original) globalThis.BroadcastChannel = original
    }
  })
})
