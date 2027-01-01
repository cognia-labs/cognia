/**
 * @jest-environment node
 */
import {
  clearAllMessagePartRenderers,
  clearMessagePartRenderersForPlugin,
  getMessagePartRenderer,
  listMessagePartRenderers,
  registerMessagePartRenderer,
  subscribeToMessagePartRenderer,
} from "./message-part-renderers"

const Stub = () => null

beforeEach(() => {
  clearAllMessagePartRenderers()
})

describe("registerMessagePartRenderer", () => {
  it("adds a new entry that getMessagePartRenderer can look up by type", () => {
    registerMessagePartRenderer("plugin-a", "weather", Stub)
    const entry = getMessagePartRenderer("weather")
    expect(entry).toBeDefined()
    expect(entry?.pluginId).toBe("plugin-a")
    expect(entry?.component).toBe(Stub)
  })

  it("returns an unregister callback that removes the entry", () => {
    const off = registerMessagePartRenderer("plugin-a", "weather", Stub)
    expect(getMessagePartRenderer("weather")).toBeDefined()
    off()
    expect(getMessagePartRenderer("weather")).toBeUndefined()
  })

  it("later registration wins; unregistering restores the prior owner", () => {
    const StubB = () => null
    const offA = registerMessagePartRenderer("plugin-a", "weather", Stub)
    const offB = registerMessagePartRenderer("plugin-b", "weather", StubB)
    expect(getMessagePartRenderer("weather")?.pluginId).toBe("plugin-b")
    offB()
    expect(getMessagePartRenderer("weather")?.pluginId).toBe("plugin-a")
    offA()
    expect(getMessagePartRenderer("weather")).toBeUndefined()
  })

  it("notifies the subscribers of a type when it resolves to another renderer", () => {
    const listener = jest.fn()
    const offSub = subscribeToMessagePartRenderer("weather", listener)
    const off = registerMessagePartRenderer("plugin-a", "weather", Stub)
    registerMessagePartRenderer("plugin-a", "other", Stub)
    expect(listener).toHaveBeenCalledTimes(1)
    off()
    expect(listener).toHaveBeenCalledTimes(2)
    offSub()
  })

  it("listMessagePartRenderers returns entries sorted by type", () => {
    registerMessagePartRenderer("p1", "zebra", Stub)
    registerMessagePartRenderer("p1", "alpha", Stub)
    registerMessagePartRenderer("p1", "mango", Stub)
    expect(listMessagePartRenderers().map((e) => e.type)).toEqual(["alpha", "mango", "zebra"])
  })
})

/** Every order in which three registrations of one key can end. */
const ORDERS = [
  [0, 1, 2],
  [0, 2, 1],
  [1, 0, 2],
  [1, 2, 0],
  [2, 0, 1],
  [2, 1, 0],
]

describe("one part type claimed by several plugins", () => {
  const owners = ["plugin-a", "plugin-b", "plugin-c"]

  it.each(ORDERS)("serves the latest live claim when they end in order %i %i %i", (...order) => {
    const offs = owners.map((id) => registerMessagePartRenderer(id, "weather", () => null))
    const live = new Set(owners)
    for (const index of order) {
      offs[index]!()
      offs[index]!()
      live.delete(owners[index]!)
      expect(getMessagePartRenderer("weather")?.pluginId).toBe([...live].at(-1))
    }
  })

  it("hands the type back to the plugin that still claims it when the other is disabled", () => {
    registerMessagePartRenderer("plugin-a", "weather", Stub)
    registerMessagePartRenderer("plugin-b", "weather", Stub)
    clearMessagePartRenderersForPlugin("plugin-b")
    expect(getMessagePartRenderer("weather")?.pluginId).toBe("plugin-a")
  })

  it("does not bring a disabled plugin back when its successor ends", () => {
    registerMessagePartRenderer("plugin-a", "weather", Stub)
    const offB = registerMessagePartRenderer("plugin-b", "weather", Stub)
    clearMessagePartRenderersForPlugin("plugin-a")
    offB()
    expect(getMessagePartRenderer("weather")).toBeUndefined()
  })

  it("ends one registration and not another of the same component by the same plugin", () => {
    const first = registerMessagePartRenderer("plugin-a", "weather", Stub)
    registerMessagePartRenderer("plugin-a", "weather", Stub)
    first()
    first()
    expect(getMessagePartRenderer("weather")?.pluginId).toBe("plugin-a")
  })
})

describe("clearMessagePartRenderersForPlugin", () => {
  it("removes every entry owned by the plugin", () => {
    registerMessagePartRenderer("plugin-a", "a1", Stub)
    registerMessagePartRenderer("plugin-a", "a2", Stub)
    registerMessagePartRenderer("plugin-b", "b1", Stub)
    clearMessagePartRenderersForPlugin("plugin-a")
    expect(getMessagePartRenderer("a1")).toBeUndefined()
    expect(getMessagePartRenderer("a2")).toBeUndefined()
    expect(getMessagePartRenderer("b1")?.pluginId).toBe("plugin-b")
  })

  it("is a no-op when the plugin has no entries", () => {
    registerMessagePartRenderer("plugin-a", "weather", Stub)
    clearMessagePartRenderersForPlugin("ghost")
    expect(getMessagePartRenderer("weather")?.pluginId).toBe("plugin-a")
  })
})
