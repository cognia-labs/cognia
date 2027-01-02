jest.mock("@/lib/plugin/character-pack/platform-availability", () => ({
  currentRuntimeProfile: () => "browser",
}))
jest.mock("@/lib/plugin/core/runtime-compatibility", () => ({
  collectPluginRuntimeProfileDiagnostics: (manifest: { level?: string }, profile: string) =>
    manifest.level ? [{ severity: manifest.level, profile }] : [],
}))

import type { PluginRow } from "@/lib/db/plugin-types"
import { pluginServiceRegistry } from "@/lib/plugin/core/service-registry"

import { hostPlanContext, installedPluginView } from "./host-plan"

const row = (lifecycle?: { intent: string; actual: string }, enabled = false) =>
  ({
    id: "p",
    version: "1.0.0",
    enabled,
    manifest: { id: "p" },
    config: { a: 1 },
    ...(lifecycle ? { lifecycle } : {}),
  }) as unknown as PluginRow

describe("installedPluginView", () => {
  it("reads the switch the way activation does, automatic activation included", () => {
    expect(installedPluginView(row(undefined, true)).enabled).toBe(true)
    expect(installedPluginView(row({ intent: "auto", actual: "active" })).enabled).toBe(true)
    expect(installedPluginView(row({ intent: "disabled", actual: "inactive" }, true)).enabled).toBe(
      false
    )
  })

  it("tells a plugin that is on from one that waits or did not start", () => {
    expect(installedPluginView(row({ intent: "enabled", actual: "active" }))).toEqual({
      id: "p",
      version: "1.0.0",
      enabled: true,
      manifest: { id: "p" },
      config: { a: 1 },
    })
    expect(installedPluginView(row({ intent: "enabled", actual: "waiting" }))).toMatchObject({
      enabled: true,
      waiting: true,
    })
    for (const actual of ["error", "dirty"])
      expect(installedPluginView(row({ intent: "enabled", actual }))).toMatchObject({
        enabled: true,
        failed: true,
      })
  })
})

describe("hostPlanContext", () => {
  it("blocks what this profile cannot run and plans against the live services", async () => {
    const host = await hostPlanContext()
    const view = (level?: string) => ({
      id: "p",
      version: "1.0.0",
      enabled: false,
      manifest: { level },
    })
    expect(host.isBlocked(view("error"))).toBe(true)
    expect(host.isBlocked(view("warning"))).toBe(false)
    expect(host.isBlocked(view())).toBe(false)
    expect(host.services).toBe(pluginServiceRegistry)
  })
})
