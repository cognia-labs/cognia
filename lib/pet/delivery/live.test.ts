/** @jest-environment jsdom */
const commitMessageDelta = jest.fn(async (..._args: unknown[]) => {})
const stampSessionLastMessage = jest.fn(async (..._args: unknown[]) => {})
jest.mock("@/lib/db/messages", () => ({
  commitMessageDelta: (...args: unknown[]) => commitMessageDelta(...args),
  stampSessionLastMessage: (...args: unknown[]) => stampSessionLastMessage(...args),
}))
const updatePetState = jest.fn(async (change: (state: unknown) => unknown) =>
  change({ stoppedSources: [{ key: "plugin:a", name: "A" }] })
)
jest.mock("@/lib/db/pet", () => ({
  updatePetState: (change: (state: unknown) => unknown) => updatePetState(change),
}))
const bumpUnread = jest.fn(async (_id: string) => {})
jest.mock("@/lib/db/session-state", () => ({ bumpUnread: (id: string) => bumpUnread(id) }))
jest.mock("@/lib/pet/settings", () => ({ petSettingsView: { get: () => null } }))
jest.mock("@/stores/chat/chat-store", () => {
  const { create } = jest.requireActual<typeof import("zustand")>("zustand")
  return {
    useChatStore: create(() => ({
      sessions: {} as Record<string, unknown>,
      activeSessionId: null as string | null,
      appendSessionMessage: jest.fn(),
      replaceSessionMessages: jest.fn(),
    })),
  }
})

import { useChatStore } from "@/stores/chat/chat-store"
import { petDeliveryDeps, restoreDeliverySource, stopDeliverySource } from "./live"

const store = useChatStore as unknown as {
  setState(patch: object): void
  getState(): { appendSessionMessage: jest.Mock; replaceSessionMessages: jest.Mock }
}
const message = { id: "m", role: "system", parts: [], metadata: { createdAt: 7 } } as never

beforeEach(() => {
  jest.clearAllMocks()
  store.setState({ sessions: {}, activeSessionId: null })
})

describe("deliveries over the app", () => {
  it("saves the row, previews its text and counts it unread", async () => {
    await petDeliveryDeps.write("c1", message, "Hello")
    expect(commitMessageDelta).toHaveBeenCalledWith("c1", { upserts: [message] })
    expect(stampSessionLastMessage).toHaveBeenCalledWith("c1", {
      parts: [{ type: "text", text: "Hello" }],
      createdAt: 7,
    })
    expect(bumpUnread).toHaveBeenCalledWith("c1")
    expect(store.getState().appendSessionMessage).not.toHaveBeenCalled()
  })

  it("puts it into an open conversation's own list too, read when the person looks at it", async () => {
    store.setState({ sessions: { c1: { status: "idle" } }, activeSessionId: "c1" })
    jest.spyOn(document, "hasFocus").mockReturnValue(true)
    await petDeliveryDeps.write("c1", message, "Hello")
    expect(store.getState().appendSessionMessage).toHaveBeenCalledWith("c1", message)
    expect(bumpUnread).not.toHaveBeenCalled()
  })

  it("takes the row off the screen again when it was not saved", async () => {
    const other = { id: "other" }
    store.setState({ sessions: { c1: { status: "idle", messages: [other, message] } } })
    commitMessageDelta.mockRejectedValueOnce(new Error("disk"))
    await expect(petDeliveryDeps.write("c1", message, "Hello")).rejects.toThrow("disk")
    expect(store.getState().replaceSessionMessages).toHaveBeenCalledWith("c1", [other])
    expect(bumpUnread).not.toHaveBeenCalled()
  })

  it("counts a saved row as left even when its preview is not", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {})
    stampSessionLastMessage.mockRejectedValueOnce(new Error("disk"))
    await expect(petDeliveryDeps.write("c1", message, "Hello")).resolves.toBeUndefined()
    warn.mockRestore()
  })

  it("rests at once in a resting conversation and after a running turn", async () => {
    await petDeliveryDeps.whenIdle("c1")
    store.setState({ sessions: { c1: { status: "streaming" } } })
    expect(petDeliveryDeps.isBusy("c1")).toBe(true)
    const rested = jest.fn()
    const waiting = petDeliveryDeps.whenIdle("c1").then(rested)
    store.setState({ sessions: { c1: { status: "awaiting_approval" } } })
    await Promise.resolve()
    expect(rested).not.toHaveBeenCalled()
    store.setState({ sessions: { c1: { status: "idle" } } })
    await waiting
    expect(rested).toHaveBeenCalledTimes(1)
  })

  it("follows the pet's quiet hours, and has nowhere to deliver without a pet", () => {
    expect(petDeliveryDeps.quietHours()).toMatchObject({ start: "23:00", end: "08:00" })
    expect(petDeliveryDeps.conversationId()).toBeNull()
  })

  it("stops and restores a source in the pet's state", async () => {
    await stopDeliverySource({ kind: "plugin", id: "b", name: "B" })
    await expect(updatePetState.mock.results[0]!.value).resolves.toMatchObject({
      stoppedSources: [{ key: "plugin:a" }, { key: "plugin:b", name: "B" }],
    })
    await restoreDeliverySource("plugin:a")
    await expect(updatePetState.mock.results[1]!.value).resolves.toMatchObject({
      stoppedSources: [],
    })
  })
})
