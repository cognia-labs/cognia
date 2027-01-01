import { loggers } from "@cognia/logging"
import { createOwnedRegistry } from "./owned-registry"

const make = () => createOwnedRegistry<string>("test")

describe("what a key resolves to", () => {
  it("is the latest registration still held, whatever order the others end in", () => {
    const registry = make()
    const offA = registry.register("a", "key", "A")
    const offB = registry.register("b", "key", "B")
    const offC = registry.register("c", "key", "C")
    offB()
    expect(registry.get("key")).toBe("C")
    offC()
    expect(registry.get("key")).toBe("A")
    offA()
    expect(registry.get("key")).toBeUndefined()
    expect(registry.list()).toEqual([])
  })

  it("does not change when a disposer runs a second time", () => {
    const registry = make()
    const first = registry.register("a", "key", "same")
    first()
    registry.register("a", "key", "same")
    first()
    expect(registry.get("key")).toBe("same")
  })

  it("keeps a plugin's runtime registration above its own declaration in either order", () => {
    const registry = make()
    registry.register("a", "key", "runtime")
    registry.declare("a", [{ key: "key", value: "declared" }])
    expect(registry.get("key")).toBe("runtime")

    const other = make()
    other.declare("a", [{ key: "key", value: "declared" }])
    const off = other.register("a", "key", "runtime")
    expect(other.get("key")).toBe("runtime")
    off()
    expect(other.get("key")).toBe("declared")

    const single = make()
    single.register("a", "key", "runtime")
    const offDeclared = single.register("a", "key", "declared", true)
    expect(single.get("key")).toBe("runtime")
    offDeclared()
    expect(single.get("key")).toBe("runtime")
  })

  it("lets a declaration take a key over from another plugin", () => {
    const registry = make()
    registry.register("a", "key", "A")
    registry.declare("b", [{ key: "key", value: "B" }])
    expect(registry.get("key")).toBe("B")
  })
})

describe("declare", () => {
  it("replaces what this plugin declared before and nothing else", () => {
    const registry = make()
    registry.register("a", "runtime", "a-runtime")
    registry.declare("b", [{ key: "other", value: "b-declared" }])
    registry.declare("a", [
      { key: "kept", value: "first" },
      { key: "dropped", value: "first" },
    ])
    registry.declare("a", [{ key: "kept", value: "second" }])
    expect(registry.list().sort()).toEqual(["a-runtime", "b-declared", "second"])
    expect(registry.get("dropped")).toBeUndefined()
  })

  it("returns a handle per entry, which ends nothing that came later", () => {
    const registry = make()
    const [stale] = registry.declare("a", [{ key: "key", value: "first" }])
    expect(stale!.isHeld()).toBe(true)
    const [current] = registry.declare("a", [{ key: "key", value: "second" }])
    expect(stale!.isHeld()).toBe(false)
    stale!.end()
    expect(registry.get("key")).toBe("second")
    registry.register("b", "key", "B")
    expect(current!.isHeld()).toBe(true)
    current!.end()
    expect(current!.isHeld()).toBe(false)
    expect(registry.get("key")).toBe("B")
  })
})

it("drops everything a plugin holds, declared and runtime", () => {
  const registry = make()
  registry.register("a", "one", "A1")
  registry.declare("a", [{ key: "two", value: "A2" }])
  registry.register("b", "one", "B1")
  registry.removeByPlugin("a")
  expect(registry.list()).toEqual(["B1"])
})

describe("listeners", () => {
  it("hear a key only when it resolves to something else", () => {
    const registry = make()
    const onKey = jest.fn()
    const onOther = jest.fn()
    const onAny = jest.fn()
    registry.subscribeKey("key", onKey)
    registry.subscribeKey("other", onOther)
    registry.subscribe(onAny)

    const offA = registry.register("a", "key", "A")
    const offB = registry.register("b", "key", "B")
    expect(onKey).toHaveBeenCalledTimes(2)
    offA()
    registry.removeByPlugin("nobody")
    expect(onKey).toHaveBeenCalledTimes(2)
    expect(registry.getRevision()).toBe(2)
    offB()
    expect(onKey).toHaveBeenCalledTimes(3)
    expect(onAny).toHaveBeenCalledTimes(3)
    expect(onOther).not.toHaveBeenCalled()
  })

  it("hear a new declaration once, with the whole of it in place", () => {
    const registry = make()
    registry.register("b", "one", "fallback")
    registry.declare("a", [
      { key: "one", value: "first" },
      { key: "two", value: "first" },
    ])
    const seen: unknown[] = []
    registry.subscribe(() => seen.push([registry.get("one"), registry.get("two")]))
    registry.declare("a", [
      { key: "one", value: "second" },
      { key: "two", value: "second" },
    ])
    expect(seen).toEqual([["second", "second"]])
  })

  it("stop after they unsubscribe, and one that throws stops nobody", () => {
    const error = jest.spyOn(loggers.plugin, "error").mockImplementation(() => {})
    const registry = make()
    const later = jest.fn()
    registry.subscribeKey("key", () => {
      throw new Error("listener")
    })
    const off = registry.subscribeKey("key", later)
    const dispose = registry.register("a", "key", "A")
    expect(typeof dispose).toBe("function")
    expect(later).toHaveBeenCalledTimes(1)
    expect(error).toHaveBeenCalledTimes(1)
    off()
    dispose()
    expect(later).toHaveBeenCalledTimes(1)
    error.mockRestore()
  })
})
