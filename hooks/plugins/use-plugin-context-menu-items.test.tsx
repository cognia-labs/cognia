/**
 * @jest-environment jsdom
 *
 * Tests for the zone-filtered context-menu hook + the CustomEvent click
 * dispatcher (`firePluginContextMenuItem`) and disabled resolution.
 */
import { act, renderHook, waitFor } from "@testing-library/react"

import {
  firePluginContextMenuItem,
  isContextMenuItemDisabled,
  usePluginContextMenuItems,
} from "./use-plugin-context-menu-items"
import {
  __resetContextMenuRegistryForTesting,
  registerContextMenuItem,
  unregisterContextMenuItemsByPlugin,
  type PluginContextMenuEntry,
} from "@/lib/plugin/context-menu/registry"
import {
  __resetContextKeysForTesting,
  setContextKey,
} from "@/lib/plugin/context-keys/context-key-store"
import type { ContextMenuClickContext, ContextMenuItem } from "@cognia/plugin-contract/types/plugin/index"

function makeEntry(overrides?: {
  id?: string
  item?: Partial<ContextMenuItem>
}): PluginContextMenuEntry {
  const id = overrides?.id ?? "p:demo"
  return {
    id,
    pluginId: "p",
    item: { id, label: "Demo", onClick: () => {}, ...overrides?.item },
  }
}

afterEach(() => {
  __resetContextMenuRegistryForTesting()
  __resetContextKeysForTesting()
})

describe("usePluginContextMenuItems", () => {
  it("filters by zone and reacts to registry mutations", async () => {
    registerContextMenuItem(makeEntry({ id: "p:msg", item: { when: "chat:message" } }))
    const { result } = renderHook(() => usePluginContextMenuItems("chat:message"))
    expect(result.current.map((e) => e.id)).toEqual(["p:msg"])

    act(() => {
      registerContextMenuItem(makeEntry({ id: "p:late", item: { when: "chat:message" } }))
      registerContextMenuItem(makeEntry({ id: "p:canvas", item: { when: "canvas" } }))
    })

    await waitFor(() => {
      expect(result.current.map((e) => e.id)).toEqual(["p:msg", "p:late"])
    })
  })

  it("follows an item's whenExpr and renders again only when its zone changes", () => {
    registerContextMenuItem(makeEntry({ id: "p:plain" }))
    registerContextMenuItem(makeEntry({ id: "p:gated", item: { whenExpr: "chat.active" } }))
    let renders = 0
    const { result } = renderHook(() => {
      renders += 1
      return usePluginContextMenuItems("chat:message")
    })
    expect(result.current.map((e) => e.id)).toEqual(["p:plain"])
    act(() => setContextKey("chat.active", true))
    expect(result.current.map((e) => e.id)).toEqual(["p:plain", "p:gated"])
    act(() => setContextKey("route.settings", true))
    expect(renders).toBe(2)
    act(() => setContextKey("chat.active", false))
    expect(result.current.map((e) => e.id)).toEqual(["p:plain"])
  })
})

describe("firePluginContextMenuItem", () => {
  const clickContext: ContextMenuClickContext = {
    target: "chat:message",
    messageId: "msg-1",
  }

  it("dispatches the plugin-context-menu CustomEvent so registered handlers fire", () => {
    const entry = makeEntry({ id: "p:fire" })
    registerContextMenuItem(entry)
    const handler = jest.fn()
    window.addEventListener("plugin-context-menu:p:fire", ((e: CustomEvent) =>
      handler(e.detail)) as EventListener)

    firePluginContextMenuItem(entry, clickContext)

    expect(handler).toHaveBeenCalledWith(clickContext)
  })

  it("no-ops when the item is disabled for the context", () => {
    const entry = makeEntry({ id: "p:off", item: { disabled: true } })
    registerContextMenuItem(entry)
    const handler = jest.fn()
    window.addEventListener("plugin-context-menu:p:off", handler)

    firePluginContextMenuItem(entry, clickContext)

    expect(handler).not.toHaveBeenCalled()
  })
})

describe("an item that stopped applying after the menu was drawn", () => {
  const clickContext: ContextMenuClickContext = { target: "chat:message", messageId: "msg-1" }
  const handler = jest.fn()

  beforeEach(() => {
    handler.mockClear()
    window.addEventListener("plugin-context-menu:p:demo", handler)
  })
  afterEach(() => window.removeEventListener("plugin-context-menu:p:demo", handler))

  it.each([
    ["its whenExpr no longer holds", () => setContextKey("chat.active", false)],
    ["its plugin is disabled", () => unregisterContextMenuItemsByPlugin("p")],
    [
      "it was registered again as disabled",
      () => registerContextMenuItem(makeEntry({ item: { disabled: true } })),
    ],
    [
      "it was registered again for another zone",
      () => registerContextMenuItem(makeEntry({ item: { when: "canvas" } })),
    ],
  ])("dispatches nothing once %s", (_why, change) => {
    setContextKey("chat.active", true)
    registerContextMenuItem(makeEntry({ item: { whenExpr: "chat.active" } }))
    const { result } = renderHook(() => usePluginContextMenuItems("chat:message"))
    const drawn = result.current[0]!
    act(change)
    firePluginContextMenuItem(drawn, clickContext)
    expect(handler).not.toHaveBeenCalled()
  })

  it("asks disabled() for the click, not for the drawing", () => {
    let busy = false
    registerContextMenuItem(makeEntry({ item: { disabled: () => busy } }))
    const { result } = renderHook(() => usePluginContextMenuItems("chat:message"))
    const drawn = result.current[0]!
    busy = true
    firePluginContextMenuItem(drawn, clickContext)
    expect(handler).not.toHaveBeenCalled()
    busy = false
    firePluginContextMenuItem(drawn, clickContext)
    expect(handler).toHaveBeenCalledTimes(1)
  })
})

describe("isContextMenuItemDisabled", () => {
  const clickContext: ContextMenuClickContext = { target: "canvas" }

  it("resolves boolean and functional disabled flags", () => {
    expect(isContextMenuItemDisabled(makeEntry(), clickContext)).toBe(false)
    expect(isContextMenuItemDisabled(makeEntry({ item: { disabled: true } }), clickContext)).toBe(
      true
    )
    expect(
      isContextMenuItemDisabled(
        makeEntry({ item: { disabled: (ctx) => ctx.target === "canvas" } }),
        clickContext
      )
    ).toBe(true)
  })

  it("treats a throwing disabled() as disabled", () => {
    expect(
      isContextMenuItemDisabled(
        makeEntry({
          item: {
            disabled: () => {
              throw new Error("boom")
            },
          },
        }),
        clickContext
      )
    ).toBe(true)
  })
})
