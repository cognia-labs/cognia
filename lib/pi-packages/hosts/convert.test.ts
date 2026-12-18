import type { InspectPluginConversionResult } from "@/lib/plugin/convert/agent-service"

import {
  assessHostPackage,
  conversionTargetsFor,
  hostConversionSource,
  hostEcosystem,
} from "./convert"

const inspection: InspectPluginConversionResult = {
  applicable: true,
  planId: "plan-1",
  sourceFormat: "claude-code",
  target: "cognia",
  pluginId: "review",
  proposedOutputDir: "1.2.0-cognia",
  files: ["plugin.json"],
  report: {
    fidelity: "structured",
    converted: [],
    warnings: [],
    blocking: [],
    delivery: {
      target: "cognia",
      surface: "cli",
      native: "ready",
      hostVerified: false,
      hosted: { status: "unavailable", capabilities: [], retained: [] },
    },
  },
}

describe("host conversion", () => {
  it("maps hosts to their ecosystems and offers every other target", () => {
    expect(hostEcosystem("gemini-cli")).toBe("gemini-cli")
    const targets = conversionTargetsFor("claude-code")
    expect(targets[0]).toBe("cognia")
    expect(targets).not.toContain("claude-code")
    expect(targets).toContain("codex")
  })

  it("splits an installed directory into root and source dir", () => {
    expect(
      hostConversionSource({
        host: "claude-code",
        path: "/h/.claude/plugins/cache/acme/review/1.2.0/",
      })
    ).toEqual({ workspaceRoot: "/h/.claude/plugins/cache/acme/review", sourceDir: "1.2.0" })
    expect(hostConversionSource({ host: "cursor", path: "C:\\Users\\me\\.cursor\\x" })).toEqual({
      workspaceRoot: "C:\\Users\\me\\.cursor",
      sourceDir: "x",
    })
    expect(hostConversionSource({ host: "cursor", path: "C:\\x" })).toEqual({
      workspaceRoot: "C:\\",
      sourceDir: "x",
    })
    expect(hostConversionSource({ host: "opencode", path: "/p/.opencode/plugins/a.ts" })).toBeNull()
    expect(hostConversionSource({ host: "opencode", path: "/p/.opencode/plugins/pkg" })).toEqual({
      workspaceRoot: "/p/.opencode/plugins",
      sourceDir: "pkg",
    })
    expect(hostConversionSource({ host: "pi", path: null })).toBeNull()
    expect(hostConversionSource({ host: "codex", path: "/" })).toBeNull()
    expect(hostConversionSource({ host: "codex", path: "relative" })).toBeNull()
  })

  it("assesses through the real inspection and reports its fidelity", async () => {
    const inspect = jest.fn(async () => inspection)
    const result = await assessHostPackage(
      { host: "claude-code", path: "/c/acme/review/1.2.0" },
      "cognia",
      { service: { inspect }, surface: "desktop" }
    )
    expect(inspect).toHaveBeenCalledWith({
      workspaceRoot: "/c/acme/review",
      sourceDir: "1.2.0",
      target: "cognia",
      surface: "desktop",
    })
    expect(result).toMatchObject({
      status: "assessed",
      sourceFormat: "claude-code",
      fidelity: "structured",
      applicable: true,
      delivery: { native: "ready" },
    })
  })

  it("separates packages with no bundle from inspections that fail", async () => {
    const inspect = jest.fn(async () => {
      throw new Error("plugin source directory does not exist")
    })
    await expect(
      assessHostPackage({ host: "opencode", path: null }, "cognia", { service: { inspect } })
    ).resolves.toEqual({ status: "not-convertible" })
    await expect(
      assessHostPackage({ host: "codex", path: "/c/p/1.0.0" }, "claude-code", {
        service: { inspect },
      })
    ).resolves.toEqual({
      status: "failed",
      error: "plugin source directory does not exist",
      conversionSource: { workspaceRoot: "/c/p", sourceDir: "1.0.0" },
    })
    expect(inspect).toHaveBeenCalledTimes(1)
  })
})
