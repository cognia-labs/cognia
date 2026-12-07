import { readFileSync } from "node:fs"
import { join } from "node:path"

import { effectiveSurface, ROUTER_FUSION_SURFACES } from "./switches"

const REPO_ROOT = join(__dirname, "..", "..", "..", "..")

describe("Router + Fusion switches", () => {
  it("[ACC:OFF-01] is off unless the master and the surface are literally true", () => {
    expect(effectiveSurface(undefined, "chat")).toBe(false)
    expect(effectiveSurface({ enabled: true }, "chat")).toBe(false)
    expect(effectiveSurface({ enabled: "true", surfaces: { chat: true } }, "chat")).toBe(false)
    expect(effectiveSurface({ enabled: true, surfaces: { chat: 1 } }, "chat")).toBe(false)
    expect(effectiveSurface({ enabled: true, surfaces: { chat: true } }, "chat")).toBe(true)
  })

  it("declares chat, both gateway lanes, agents/workflows, utilities and the companion", () => {
    expect(ROUTER_FUSION_SURFACES).toEqual([
      "chat",
      "gatewayRuns",
      "gatewayPassthroughLedger",
      "agentsWorkflows",
      "utilityLedger",
      // WP-C: web and mobile companions reach runs over the companion RPC.
      "companion",
    ])
  })

  it("has the companion surface asked by the companion bridge, the one call site that wires it", () => {
    const source = readFileSync(
      join(REPO_ROOT, "lib", "router-fusion", "gate", "companion-bridge.ts"),
      "utf8"
    )
    expect(source).toMatch(/routerFusionGate\([^)]*"companion"\)/)
  })

  it("stays a zero-import leaf the shared send path can load on the off path", () => {
    const source = readFileSync(join(__dirname, "switches.ts"), "utf8")
    expect(source).not.toMatch(/^\s*import\s/m)
  })
})
