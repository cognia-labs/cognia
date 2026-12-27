import { readFileSync } from "node:fs"
import { join } from "node:path"

import {
  advisorCollaborationEnabled,
  collaborationLimitsOf,
  DEFAULT_COLLABORATION_LIMITS,
  DEFAULT_ROUTER_FUSION_SURFACES,
  effectiveSurface,
  externalEngineCollaborationVerified,
  planExecuteCollaborationEnabled,
  routerFusionAvailable,
  ROUTER_FUSION_SURFACES,
  shadowRoutingCollaborationEnabled,
  surfaceSwitch,
} from "./switches"

const REPO_ROOT = join(__dirname, "..", "..", "..", "..")

describe("Router + Fusion switches", () => {
  it("[ACC:OFF-01] reads each switch as set, or by its default when unset or malformed", () => {
    // Never configured: Router + Fusion is available; the ledgers of Agents,
    // workflows and utility calls are on; ordinary chat, the gateway and the
    // companion are not routed until the person turns them on.
    expect(routerFusionAvailable(undefined)).toBe(true)
    expect(DEFAULT_ROUTER_FUSION_SURFACES).toEqual({
      chat: false,
      gatewayRuns: false,
      gatewayPassthroughLedger: false,
      agentsWorkflows: true,
      utilityLedger: true,
      companion: false,
    })
    for (const surface of ROUTER_FUSION_SURFACES) {
      expect(effectiveSurface(undefined, surface)).toBe(DEFAULT_ROUTER_FUSION_SURFACES[surface])
      expect(effectiveSurface(null, surface)).toBe(DEFAULT_ROUTER_FUSION_SURFACES[surface])
    }
    // A malformed value is the default, never a truthy guess.
    expect(effectiveSurface({ enabled: "false", surfaces: { chat: true } }, "chat")).toBe(true)
    expect(effectiveSurface({ enabled: true, surfaces: { chat: 1 } }, "chat")).toBe(false)
    expect(surfaceSwitch({ surfaces: null }, "utilityLedger")).toBe(true)
    // As set: the master turns every surface off; a surface switch overrides its default.
    expect(effectiveSurface({ enabled: false }, "agentsWorkflows")).toBe(false)
    expect(effectiveSurface({ surfaces: { utilityLedger: false } }, "utilityLedger")).toBe(false)
    expect(effectiveSurface({ surfaces: { chat: true } }, "chat")).toBe(true)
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

  it("keeps Advisor, Plan-Execute, shadow routing, and external engine gates independently toggleable", () => {
    // Master on: Advisor and Plan-Execute can be turned off independently for one-click rollback.
    expect(advisorCollaborationEnabled(undefined)).toBe(true)
    expect(planExecuteCollaborationEnabled(undefined)).toBe(true)
    expect(shadowRoutingCollaborationEnabled(undefined)).toBe(false)
    expect(externalEngineCollaborationVerified(undefined, "claude-code")).toBe(false)
    expect(externalEngineCollaborationVerified(undefined, "codex")).toBe(false)

    // Turning off Plan-Execute leaves Advisor intact (and vice versa).
    const advisorOnly = {
      enabled: true,
      collaboration: { advisorEnabled: true, planExecuteEnabled: false },
    }
    expect(advisorCollaborationEnabled(advisorOnly)).toBe(true)
    expect(planExecuteCollaborationEnabled(advisorOnly)).toBe(false)

    // Turning off master kills all collaboration paths & shadow routing.
    const masterOff = {
      enabled: false,
      collaboration: {
        advisorEnabled: true,
        planExecuteEnabled: true,
        shadowRoutingEnabled: true,
        externalEnginesVerified: { claudeCode: true, codex: true },
      },
    }
    expect(advisorCollaborationEnabled(masterOff)).toBe(false)
    expect(planExecuteCollaborationEnabled(masterOff)).toBe(false)
    expect(shadowRoutingCollaborationEnabled(masterOff)).toBe(false)
    expect(externalEngineCollaborationVerified(masterOff, "claude-code")).toBe(false)

    // Bounded limits clamp safely and fall back on invalid inputs.
    expect(collaborationLimitsOf(undefined)).toEqual(DEFAULT_COLLABORATION_LIMITS)
    expect(
      collaborationLimitsOf({
        collaboration: { maxConsultations: 99, maxExecutorStepsPerSegment: 0, maxReplanCycles: -3 },
      })
    ).toEqual({ maxConsultations: 10, maxExecutorStepsPerSegment: 1, maxReplanCycles: 0 })
  })

  it("stays a zero-import leaf the shared send path can load on the off path", () => {
    const source = readFileSync(join(__dirname, "switches.ts"), "utf8")
    expect(source).not.toMatch(/^\s*import\s/m)
  })
})
