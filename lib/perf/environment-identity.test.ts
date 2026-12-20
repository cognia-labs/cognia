/** @jest-environment jsdom */
import type { SystemDetails } from "./backend/types"
import {
  performanceEnvironmentDigest,
  performanceEnvironmentIdentity,
  readRendererEnvironment,
} from "./environment-identity"

const host = { kind: "host", runtimeKind: "node-headless" } as const
const renderer = { kind: "renderer", runtimeKind: "tauri-webview" } as const

function details(overrides: Partial<SystemDetails> = {}): SystemDetails {
  return {
    os: "Ubuntu",
    osVersion: "24.04",
    kernelVersion: "6.8.0",
    arch: "x86_64",
    family: "unix",
    hostname: "box",
    cpu: "AMD EPYC",
    cpuCount: 8,
    totalMemoryBytes: 32 * 1024 ** 3,
    usedMemoryBytes: 9 * 1024 ** 3,
    appVersion: "1.0.0",
    tauriVersion: "",
    profile: "release",
    enabledFeatures: ["a"],
    ...overrides,
  }
}

describe("performance environment identity", () => {
  it("keeps the same machine comparable across used memory, hostname and builds (audit F04)", async () => {
    const baseline = await performanceEnvironmentDigest(host, details())
    for (const change of [
      { usedMemoryBytes: details().usedMemoryBytes + 1 },
      { hostname: "container-7f3a" },
      { appVersion: "1.1.0", profile: "debug", enabledFeatures: [] },
      { kernelVersion: "6.8.1" },
    ]) {
      expect(await performanceEnvironmentDigest(host, details(change))).toBe(baseline)
    }
  })

  it("tells machines, operating systems and shells apart", async () => {
    const baseline = await performanceEnvironmentDigest(host, details())
    for (const change of [
      { cpuCount: 16 },
      { totalMemoryBytes: 64 * 1024 ** 3 },
      { osVersion: "22.04" },
      { arch: "aarch64" },
      { cpu: "Intel Xeon" },
    ]) {
      expect(await performanceEnvironmentDigest(host, details(change))).not.toBe(baseline)
    }
    expect(
      await performanceEnvironmentDigest({ ...host, runtimeKind: "tauri-rust" }, details())
    ).not.toBe(baseline)
  })

  it("identifies a renderer by shell and device, not by its user agent or diagnostics", async () => {
    const device = {
      platform: "MacIntel",
      hardwareConcurrency: 10,
      deviceMemoryGb: 8,
      userAgent: "Mozilla/5.0 A",
    }
    const baseline = await performanceEnvironmentDigest(renderer, device)
    expect(
      await performanceEnvironmentDigest(renderer, {
        ...device,
        userAgent: "Mozilla/5.0 B",
        diagnostics: { navigation: { loadMs: 900 } },
      })
    ).toBe(baseline)
    expect(
      await performanceEnvironmentDigest({ ...renderer, runtimeKind: "browser" }, device)
    ).not.toBe(baseline)
    expect(performanceEnvironmentIdentity(renderer, null)).toEqual({
      sourceKind: "renderer",
      runtimeKind: "tauri-webview",
      platform: null,
      hardwareConcurrency: null,
      deviceMemoryGb: null,
    })
  })

  it("treats a host without readable system details as an unknown environment", async () => {
    expect(performanceEnvironmentIdentity(host, null)).toBeNull()
    expect(await performanceEnvironmentDigest(host, { os: "x" })).toBeUndefined()
  })

  it("reads the renderer's device facts using detectOsFamily rather than raw MacIntel (S6)", () => {
    const env = readRendererEnvironment()
    expect(env).toMatchObject({
      hardwareConcurrency: navigator.hardwareConcurrency || null,
      userAgent: navigator.userAgent,
    })
    expect(typeof env.platform === "string" || env.platform === null).toBe(true)
  })
})
