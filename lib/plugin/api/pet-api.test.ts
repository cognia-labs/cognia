/**
 * Tests for the Pet Plugin API (`ctx.pet`, ADR-0273): the capability no-op
 * gate, `pet:read` gating, the view projected from the `pet.status` topic,
 * change events, availability, and parity with the published catalog.
 */

import { readFileSync } from "node:fs"
import { join } from "node:path"

jest.mock("@/lib/platform/detect", () => ({
  detectPlatform: jest.fn(() => "tauri"),
  isTauri: jest.fn(() => true),
}))

const deliver = jest.fn()
jest.mock("@/lib/pet/delivery/live", () => ({
  deliver: (request: unknown) => deliver(request),
}))

import { detectPlatform, isTauri } from "@/lib/platform/detect"
import { resetPluginRateLimiter } from "@/lib/plugin/security/rate-limiter"
import { __resetTopicsForTesting, clearTopic, publishTopic } from "@/lib/runtime/topics"
import { getPermissionGuard, resetPermissionGuard } from "@/lib/plugin/security"
import { PermissionError } from "@/lib/plugin/security/permission-guard"
import type { PetStatusTopic } from "@/types/pet/topics"
import { createPetAPI, PET_API_PERMISSIONS, projectPluginPetView } from "./pet-api"

const detectPlatformMock = detectPlatform as jest.Mock
const isTauriMock = isTauri as jest.Mock

const PLUGIN = "pet-plugin"
const NOW = 1_000_000

function setMockPlatform(platform: "tauri" | "web") {
  detectPlatformMock.mockReturnValue(platform)
  isTauriMock.mockReturnValue(platform === "tauri")
}

function status(patch: Partial<PetStatusTopic> = {}): PetStatusTopic {
  return { enabled: true, figureVisible: true, dndUntil: null, ...patch }
}

let clock = NOW

function grantedApi() {
  getPermissionGuard().registerPlugin(PLUGIN, ["pet:read"])
  return createPetAPI({ pluginId: PLUGIN, capabilities: ["pet"], now: () => clock })
}

beforeEach(() => {
  __resetTopicsForTesting()
  resetPermissionGuard()
  setMockPlatform("tauri")
  clock = NOW
})

describe("projectPluginPetView", () => {
  it("is null where nobody publishes the topic", () => {
    expect(projectPluginPetView(undefined, NOW)).toBeNull()
  })

  it("reports do not disturb only before its end", () => {
    expect(projectPluginPetView(status({ dndUntil: NOW + 1 }), NOW)?.doNotDisturb).toBe(true)
    expect(projectPluginPetView(status({ dndUntil: NOW }), NOW)?.doNotDisturb).toBe(false)
  })

  it("never reports a figure for a switched-off pet", () => {
    expect(projectPluginPetView(status({ enabled: false, figureVisible: true }), NOW)).toEqual({
      enabled: false,
      figureVisible: false,
      doNotDisturb: false,
    })
  })
})

describe("capability gate", () => {
  it("is a warn-once no-op without the 'pet' capability", async () => {
    getPermissionGuard().registerPlugin(PLUGIN, ["pet:read"])
    publishTopic("pet.status", status())
    const api = createPetAPI({ pluginId: PLUGIN, capabilities: [] })
    await expect(api.getView()).resolves.toBeNull()
    await expect(api.getAvailability()).resolves.toEqual({
      available: false,
      reason: "missing-capability",
    })
    const listener = jest.fn()
    const dispose = api.onEvent(listener)
    publishTopic("pet.status", status({ figureVisible: false }))
    expect(listener).not.toHaveBeenCalled()
    dispose()
  })
})

describe("permission gating", () => {
  it("fails closed without pet:read", () => {
    getPermissionGuard().registerPlugin(PLUGIN, [])
    const api = createPetAPI({ pluginId: PLUGIN, capabilities: ["pet"] })
    // The guard's fast path throws synchronously (no confirm tier involved).
    expect(() => api.getView()).toThrow(PermissionError)
    expect(() => api.getAvailability()).toThrow(PermissionError)
    expect(() => api.onEvent(() => {})).toThrow(PermissionError)
  })
})

describe("getView", () => {
  it("projects the published status", async () => {
    publishTopic("pet.status", status({ figureVisible: false, dndUntil: NOW + 60_000 }))
    await expect(grantedApi().getView()).resolves.toEqual({
      enabled: true,
      figureVisible: false,
      doNotDisturb: true,
    })
  })

  it("is null before the pet publishes", async () => {
    await expect(grantedApi().getView()).resolves.toBeNull()
  })
})

describe("getAvailability", () => {
  it("is available for a switched-on pet on the desktop shell", async () => {
    publishTopic("pet.status", status())
    await expect(grantedApi().getAvailability()).resolves.toEqual({ available: true })
  })

  it("explains each unavailable state", async () => {
    publishTopic("pet.status", status({ enabled: false }))
    await expect(grantedApi().getAvailability()).resolves.toEqual({
      available: false,
      reason: "disabled",
    })
    setMockPlatform("web")
    await expect(grantedApi().getAvailability()).resolves.toEqual({
      available: false,
      reason: "unsupported-host",
    })
  })

  it("treats a pet that never published as switched off", async () => {
    await expect(grantedApi().getAvailability()).resolves.toEqual({
      available: false,
      reason: "disabled",
    })
  })
})

describe("onEvent", () => {
  it("delivers each change of the view once, with the new view", () => {
    publishTopic("pet.status", status())
    const api = grantedApi()
    const seen: unknown[] = []
    const dispose = api.onEvent((event) => seen.push(event))
    // Same view, new object: not a change.
    publishTopic("pet.status", status())
    clock = NOW + 5
    publishTopic("pet.status", status({ dndUntil: NOW + 100 }))
    // The publisher republishes when do not disturb ends.
    clock = NOW + 100
    publishTopic("pet.status", status({ dndUntil: NOW + 100 }))
    dispose()
    publishTopic("pet.status", status({ figureVisible: false }))
    expect(seen).toEqual([
      {
        kind: "changed",
        view: { enabled: true, figureVisible: true, doNotDisturb: true },
        at: NOW + 5,
      },
      {
        kind: "changed",
        view: { enabled: true, figureVisible: true, doNotDisturb: false },
        at: NOW + 100,
      },
    ])
  })

  it("stays quiet while the publisher is gone and reports the first view after it returns", () => {
    publishTopic("pet.status", status())
    const api = grantedApi()
    const listener = jest.fn()
    api.onEvent(listener)
    clearTopic("pet.status")
    expect(listener).not.toHaveBeenCalled()
    publishTopic("pet.status", status())
    expect(listener).toHaveBeenCalledWith({
      kind: "changed",
      view: { enabled: true, figureVisible: true, doNotDisturb: false },
      at: NOW,
    })
  })

  it("swallows subscriber errors", () => {
    publishTopic("pet.status", status())
    const api = grantedApi()
    api.onEvent(() => {
      throw new Error("boom")
    })
    expect(() => publishTopic("pet.status", status({ figureVisible: false }))).not.toThrow()
  })
})

describe("published contract", () => {
  const catalog = JSON.parse(
    readFileSync(join(process.cwd(), "packages/plugin-contract/contract/catalog.json"), "utf8")
  ) as {
    apiNamespaces: Array<{
      id: string
      methods: Array<{ name: string; requiredPermissions: string[] }>
    }>
    permissions: string[]
  }
  const namespace = catalog.apiNamespaces.find((n) => n.id === "pet")!

  it("lists exactly the methods the host implements", () => {
    expect(namespace.methods.map((m) => m.name).sort()).toEqual(
      Object.keys(PET_API_PERMISSIONS).sort()
    )
  })

  it("declares the permission the host enforces for every method", () => {
    for (const method of namespace.methods) {
      const enforced = PET_API_PERMISSIONS[method.name as keyof typeof PET_API_PERMISSIONS]
      expect({ method: method.name, required: method.requiredPermissions }).toEqual({
        method: method.name,
        required: [enforced],
      })
    }
  })

  it("no longer publishes the nurture permission", () => {
    expect(catalog.permissions).not.toContain("pet:interact")
  })
})

describe("ctx.pet.deliver", () => {
  const api = (permissions = ["pet:deliver"]) => {
    getPermissionGuard().registerPlugin(PLUGIN, permissions as never)
    return createPetAPI({ pluginId: PLUGIN, pluginName: "News", capabilities: ["pet"] })
  }
  beforeEach(() => {
    resetPluginRateLimiter()
    deliver.mockReset().mockResolvedValue({ delivered: true })
  })

  it("leaves a message under the plugin's own name, whatever the call says", async () => {
    await expect(
      api().deliver({ text: "hi", title: 7, link: "https://e.org", source: "x" } as never)
    ).resolves.toEqual({ delivered: true })
    expect(deliver).toHaveBeenCalledWith({
      source: { kind: "plugin", id: PLUGIN, name: "News" },
      text: "hi",
      link: "https://e.org",
    })
    await api().deliver(null as never)
    expect(deliver).toHaveBeenLastCalledWith(expect.objectContaining({ text: "" }))
  })

  it("needs its own permission, and hands a refusal back", async () => {
    await expect(async () => api(["pet:read"]).deliver({ text: "hi" })).rejects.toThrow()
    expect(deliver).not.toHaveBeenCalled()
    deliver.mockResolvedValueOnce({ delivered: false, reason: "stopped" })
    await expect(api().deliver({ text: "hi" })).resolves.toEqual({
      delivered: false,
      reason: "stopped",
    })
    await expect(
      createPetAPI({ pluginId: PLUGIN, capabilities: [] }).deliver({ text: "hi" })
    ).resolves.toEqual({ delivered: false, reason: "missing-capability" })
  })

  it("stops a loop before it reaches the pet", async () => {
    const pet = api()
    for (let call = 0; call < 10; call += 1) await pet.deliver({ text: "hi" })
    await expect(async () => pet.deliver({ text: "hi" })).rejects.toThrow("Rate limit")
    expect(deliver).toHaveBeenCalledTimes(10)
  })
})
