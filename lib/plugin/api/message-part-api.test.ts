/**
 * @jest-environment node
 */
import { memo } from "react"
import { createMessagePartAPI } from "./message-part-api"
import { clearAllMessagePartRenderers, getMessagePartRenderer } from "./message-part-renderers"

import { initializePluginPermissions, clearAllPluginApiPermissions } from "./permission-api"

const Stub = () => null

jest.mock("../core/logger", () => ({
  createPluginSystemLogger: () => ({
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
    trace: jest.fn(),
  }),
}))

beforeEach(() => {
  clearAllPluginApiPermissions()
  initializePluginPermissions("plugin-a", ["extension:ui"])
  initializePluginPermissions("plugin-b", ["extension:ui"])
  initializePluginPermissions("r11-render", ["extension:ui"])
  clearAllMessagePartRenderers()
})

describe("createMessagePartAPI", () => {
  it("registers a renderer via the API and exposes it on the registry", () => {
    const api = createMessagePartAPI("plugin-a")
    const off = api.registerPartRenderer("weather", Stub)
    expect(getMessagePartRenderer("weather")?.pluginId).toBe("plugin-a")
    off()
    expect(getMessagePartRenderer("weather")).toBeUndefined()
  })

  it("rejects reserved type prefixes (`tool-`)", () => {
    const api = createMessagePartAPI("plugin-a")
    const off = api.registerPartRenderer("tool-Bash", Stub)
    expect(getMessagePartRenderer("tool-Bash")).toBeUndefined()
    off() // noop unregister — should not throw
  })

  it("rejects reserved exact types (artifact / sources / canvas / a2ui)", () => {
    const api = createMessagePartAPI("plugin-a")
    for (const type of [
      "artifact",
      "sources",
      "canvas",
      "a2ui",
      "subagent",
      "agent-team-dispatch",
      // Routed through the host's tool renderer, same as `tool-*`.
      "dynamic-tool",
    ]) {
      api.registerPartRenderer(type, Stub)
      expect(getMessagePartRenderer(type)).toBeUndefined()
    }
  })

  it("rejects host-owned simple types (text / reasoning / file)", () => {
    const api = createMessagePartAPI("plugin-a")
    api.registerPartRenderer("text", Stub)
    expect(getMessagePartRenderer("text")).toBeUndefined()
    api.registerPartRenderer("reasoning", Stub)
    expect(getMessagePartRenderer("reasoning")).toBeUndefined()
    api.registerPartRenderer("file", Stub)
    expect(getMessagePartRenderer("file")).toBeUndefined()
  })

  it("rejects empty string types", () => {
    const api = createMessagePartAPI("plugin-a")
    const off = api.registerPartRenderer("", Stub)
    expect(typeof off).toBe("function")
  })

  it("allows registration for an arbitrary plugin-owned type", () => {
    const api = createMessagePartAPI("plugin-a")
    api.registerPartRenderer("my-plugin:dashboard", Stub)
    expect(getMessagePartRenderer("my-plugin:dashboard")).toBeDefined()
  })
})

it("takes a memo component and refuses a value that is not one, naming the call", () => {
  const api = createMessagePartAPI("plugin-a")
  api.registerPartRenderer("weather", memo(Stub))
  expect(getMessagePartRenderer("weather")).toBeDefined()
  expect(() => api.registerPartRenderer("news", undefined as never)).toThrow(
    /^messagePart\.registerPartRenderer\("news"\): the component is not a React component: .* got undefined$/
  )
  expect(getMessagePartRenderer("news")).toBeUndefined()
})

it("R11 registration supplies the synchronous cold refusal policy", async () => {
  const { bindPluginCallbacks } = await import("@/lib/plugin/core/invocation-identity")
  const { configurePersonalDispatchFence } = await import("@/lib/execution/personal-operation")
  const restore = configurePersonalDispatchFence(() => undefined)
  const guest = jest.fn(() => null)
  try {
    createMessagePartAPI("r11-render").registerPartRenderer("r11-part", guest)
    const callback = bindPluginCallbacks("r11-policy", guest, () => ({
      executionRunId: "r11-cold",
    }))
    expect(callback()).toBe(null)
    expect(guest).not.toHaveBeenCalled()
  } finally {
    restore()
  }
})

it("throws when the plugin lacks the extension:ui permission", () => {
  initializePluginPermissions("unprivileged", [])
  const api = createMessagePartAPI("unprivileged")
  expect(() => api.registerPartRenderer("weather", Stub)).toThrow(/extension:ui/)
})
