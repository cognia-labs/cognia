/**
 * Tests for the renderer-side plugin context-menu registry: zone
 * filtering, per-plugin bulk removal, snapshot stability, subscription.
 */

import type { ContextMenuItem } from "@cognia/plugin-contract/types/plugin/index"

import {
  __resetContextMenuRegistryForTesting,
  getApplicableContextMenuItem,
  listContextMenuItemsForZone,
  registerContextMenuItem,
  subscribeContextMenuItems,
  unregisterContextMenuItemsByPlugin,
} from "./registry"
import {
  setContextKey,
  __resetContextKeysForTesting,
} from "@/lib/plugin/context-keys/context-key-store"

function makeItem(overrides?: Partial<ContextMenuItem>): ContextMenuItem {
  return {
    id: "demo",
    label: "Demo",
    onClick: () => {},
    ...overrides,
  }
}

afterEach(() => {
  __resetContextMenuRegistryForTesting()
  __resetContextKeysForTesting()
})

describe("zone filtering", () => {
  it("returns items targeting the requested zone", () => {
    registerContextMenuItem({
      id: "p:msg",
      pluginId: "p",
      item: makeItem({ id: "p:msg", when: "chat:message" }),
    })
    registerContextMenuItem({
      id: "p:canvas",
      pluginId: "p",
      item: makeItem({ id: "p:canvas", when: ["canvas", "editor"] }),
    })

    expect(listContextMenuItemsForZone("chat:message").map((e) => e.id)).toEqual(["p:msg"])
    expect(listContextMenuItemsForZone("canvas").map((e) => e.id)).toEqual(["p:canvas"])
    expect(listContextMenuItemsForZone("editor").map((e) => e.id)).toEqual(["p:canvas"])
  })

  it("treats an undefined when as every zone", () => {
    registerContextMenuItem({ id: "p:any", pluginId: "p", item: makeItem({ id: "p:any" }) })

    expect(listContextMenuItemsForZone("chat:message")).toHaveLength(1)
    expect(listContextMenuItemsForZone("canvas")).toHaveLength(1)
  })
})

describe("whenExpr state filtering", () => {
  it("hides an item while its whenExpr is unmet and shows it when met", () => {
    registerContextMenuItem({
      id: "p:gated",
      pluginId: "p",
      item: makeItem({ id: "p:gated", whenExpr: "chat.active" }),
    })

    expect(listContextMenuItemsForZone("chat:message")).toHaveLength(0)
    setContextKey("chat.active", true)
    expect(listContextMenuItemsForZone("chat:message").map((e) => e.id)).toEqual(["p:gated"])
  })

  it("does not gate items without a whenExpr", () => {
    registerContextMenuItem({ id: "p:plain", pluginId: "p", item: makeItem({ id: "p:plain" }) })
    expect(listContextMenuItemsForZone("chat:message")).toHaveLength(1)
  })
})

describe("lifecycle", () => {
  it("requires id and pluginId", () => {
    expect(() => registerContextMenuItem({ id: "", pluginId: "p", item: makeItem() })).toThrow(
      /id is required/
    )
    expect(() => registerContextMenuItem({ id: "x", pluginId: "", item: makeItem() })).toThrow(
      /pluginId is required/
    )
  })

  it("a disposer ends its own registration of an item and no other", () => {
    const labels = () => listContextMenuItemsForZone("canvas").map(({ item }) => item.label)
    const register = (label: string) =>
      registerContextMenuItem({ id: "p:x", pluginId: "p", item: makeItem({ label }) })
    const endFirst = register("First")
    const endSecond = register("Second")
    endFirst()
    endFirst()
    expect(labels()).toEqual(["Second"])
    const endThird = register("Third")
    endThird()
    expect(labels()).toEqual(["Second"])
    endSecond()
    expect(labels()).toEqual([])
  })

  it("bulk-removes a plugin's items and leaves others intact", () => {
    registerContextMenuItem({ id: "a:1", pluginId: "a", item: makeItem({ id: "a:1" }) })
    registerContextMenuItem({ id: "a:2", pluginId: "a", item: makeItem({ id: "a:2" }) })
    registerContextMenuItem({ id: "b:1", pluginId: "b", item: makeItem({ id: "b:1" }) })

    unregisterContextMenuItemsByPlugin("a")
    expect(listContextMenuItemsForZone("canvas").map((e) => e.id)).toEqual(["b:1"])
  })

  it("keeps a zone's list the same until something in it changes", () => {
    registerContextMenuItem({ id: "p:x", pluginId: "p", item: makeItem({ when: "canvas" }) })
    const first = listContextMenuItemsForZone("canvas")
    registerContextMenuItem({ id: "p:y", pluginId: "p", item: makeItem({ when: "editor" }) })
    setContextKey("route.settings", true)
    expect(listContextMenuItemsForZone("canvas")).toBe(first)

    registerContextMenuItem({ id: "p:z", pluginId: "p", item: makeItem({ when: "canvas" }) })
    expect(listContextMenuItemsForZone("canvas").map((e) => e.id)).toEqual(["p:x", "p:z"])
  })

  it("finds the current registration of an item, and only where it applies", () => {
    registerContextMenuItem({ id: "p:x", pluginId: "p", item: makeItem({ when: "canvas" }) })
    const item = makeItem({ when: "canvas", label: "Renamed", whenExpr: "chat.active" })
    registerContextMenuItem({ id: "p:x", pluginId: "p", item })
    expect(getApplicableContextMenuItem("p:x", "canvas")).toBeUndefined()
    setContextKey("chat.active", true)
    expect(getApplicableContextMenuItem("p:x", "canvas")?.item.label).toBe("Renamed")
    expect(getApplicableContextMenuItem("p:x", "editor")).toBeUndefined()
    expect(getApplicableContextMenuItem("p:gone", "canvas")).toBeUndefined()
  })

  it("notifies subscribers of item and context-key changes", () => {
    const listener = jest.fn()
    const off = subscribeContextMenuItems(listener)

    registerContextMenuItem({ id: "p:x", pluginId: "p", item: makeItem({ id: "p:x" }) })
    expect(listener).toHaveBeenCalledTimes(1)
    setContextKey("chat.active", true)
    expect(listener).toHaveBeenCalledTimes(2)
    off()
    setContextKey("chat.active", false)
    expect(listener).toHaveBeenCalledTimes(2)
  })
})
