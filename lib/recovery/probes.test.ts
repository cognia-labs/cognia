import { RECOVERY_ORDER, type RecoverySubsystem } from "@cognia/logging"

import {
  formatRecoverySummary,
  KNOWN_RECOVERY_REASON_CODES,
  parseRecoveryReasonCode,
  PROBE_FALLBACK_REASON,
  createRecoveryProbes,
  runProbe,
  runRecoverySequence,
  type RecoveryProbeDeps,
  type RecoveryProbeSet,
} from "./probes"
import { measureSpan } from "@/lib/perf/app-timing"

jest.mock("@/lib/perf/app-timing", () => {
  const actual = jest.requireActual("@/lib/perf/app-timing")
  return { ...actual, measureSpan: jest.fn() }
})

function healthyDeps(overrides: Partial<RecoveryProbeDeps> = {}): RecoveryProbeDeps {
  return {
    countPluginRows: async () => 3,
    listPluginManifests: async () => [{ id: "web-tools", manifest: { id: "web-tools" } }],
    loadShippedBuiltinManifests: async () => new Map(),
    validateManifest: () => ({ valid: true }),
    getSidecarStatus: async () => ({ ready: true }),
    listConnectorAdapterIds: () => ["lark", "slack"],
    listReferencedConnectorAdapterIds: async () => ["lark"],
    listWorkflowIds: async () => ["workflow-1"],
    listExternalAgentIds: async () => ["claude-code"],
    ...overrides,
  }
}

async function results(probes: RecoveryProbeSet) {
  const entries = await Promise.all(
    RECOVERY_ORDER.map(async (subsystem) => [subsystem, await probes[subsystem]()] as const)
  )
  return Object.fromEntries(entries) as Record<
    RecoverySubsystem,
    { ok: boolean; reasonCode?: string }
  >
}

describe("recovery probes", () => {
  it("covers every subsystem in the recovery order", () => {
    const probes = createRecoveryProbes(healthyDeps())
    expect(Object.keys(probes).sort()).toEqual([...RECOVERY_ORDER].sort())
  })

  it("passes every group on a healthy host", async () => {
    const all = await results(createRecoveryProbes(healthyDeps()))
    for (const subsystem of RECOVERY_ORDER) {
      expect({ subsystem, ...all[subsystem] }).toEqual({ subsystem, ok: true })
    }
  })

  describe("database", () => {
    it("fails when the row count is not a real count", async () => {
      const probes = createRecoveryProbes(healthyDeps({ countPluginRows: async () => NaN }))
      await expect(probes.database()).resolves.toEqual({
        ok: false,
        reasonCode: "database.unreadable",
      })
    })

    it("accepts an empty but readable database", async () => {
      const probes = createRecoveryProbes(healthyDeps({ countPluginRows: async () => 0 }))
      await expect(probes.database()).resolves.toEqual({ ok: true })
    })
  })

  describe("plugins", () => {
    it("fails on an invalid manifest and names the reason", async () => {
      const probes = createRecoveryProbes(
        healthyDeps({ validateManifest: () => ({ valid: false }) })
      )
      await expect(probes.plugins()).resolves.toEqual({
        ok: false,
        reasonCode: "plugins.manifest_invalid",
      })
    })

    it("passes when no plugins are installed", async () => {
      const probes = createRecoveryProbes(healthyDeps({ listPluginManifests: async () => [] }))
      await expect(probes.plugins()).resolves.toEqual({ ok: true })
    })

    describe("built-in rows", () => {
      const staleRow = {
        id: "cognia-arknights-theme",
        manifest: { id: "cognia-arknights-theme", stale: true },
        path: "builtin://cognia-arknights-theme",
      }
      const validUnlessStale = (manifest: unknown) => ({
        valid: !(manifest as { stale?: boolean }).stale,
      })

      it("judges a built-in by the manifest this build ships, not its stale stored copy", async () => {
        const probes = createRecoveryProbes(
          healthyDeps({
            listPluginManifests: async () => [staleRow],
            loadShippedBuiltinManifests: async () =>
              new Map([["cognia-arknights-theme", { id: "cognia-arknights-theme" }]]),
            validateManifest: validUnlessStale,
          })
        )
        await expect(probes.plugins()).resolves.toEqual({ ok: true })
      })

      it("still fails when the shipped built-in manifest is itself invalid", async () => {
        const probes = createRecoveryProbes(
          healthyDeps({
            listPluginManifests: async () => [{ ...staleRow, manifest: { id: staleRow.id } }],
            loadShippedBuiltinManifests: async () =>
              new Map([["cognia-arknights-theme", { id: staleRow.id, stale: true }]]),
            validateManifest: validUnlessStale,
          })
        )
        await expect(probes.plugins()).resolves.toEqual({
          ok: false,
          reasonCode: "plugins.manifest_invalid",
        })
      })

      it("ignores a retired built-in this build no longer ships", async () => {
        const probes = createRecoveryProbes(
          healthyDeps({
            listPluginManifests: async () => [staleRow],
            loadShippedBuiltinManifests: async () => new Map(),
            validateManifest: validUnlessStale,
          })
        )
        await expect(probes.plugins()).resolves.toEqual({ ok: true })
      })

      it("keeps judging an installed plugin by its stored manifest", async () => {
        const loadShippedBuiltinManifests = jest.fn(async () => new Map<string, unknown>())
        const probes = createRecoveryProbes(
          healthyDeps({
            listPluginManifests: async () => [
              { id: "third-party", manifest: { stale: true }, path: "/plugins/third-party" },
            ],
            loadShippedBuiltinManifests,
            validateManifest: validUnlessStale,
          })
        )
        await expect(probes.plugins()).resolves.toEqual({
          ok: false,
          reasonCode: "plugins.manifest_invalid",
        })
        // The built-in registry is only loaded when a built-in row needs it.
        expect(loadShippedBuiltinManifests).not.toHaveBeenCalled()
      })

      it("skips invalid user plugin manifests when skipUserPlugins is active", async () => {
        const probes = createRecoveryProbes(
          healthyDeps({
            listPluginManifests: async () => [
              { id: "broken-user", manifest: { stale: true }, path: "/plugins/broken-user" },
            ],
            validateManifest: validUnlessStale,
            getPluginStartupHolds: async () => ({
              skipUserPlugins: true,
              heldPluginIds: new Set(),
            }),
          })
        )
        await expect(probes.plugins()).resolves.toEqual({ ok: true })
      })

      it("skips invalid manifests for held plugin ids while still failing unheld ones", async () => {
        const probes = createRecoveryProbes(
          healthyDeps({
            listPluginManifests: async () => [
              { id: "quarantined-plugin", manifest: { stale: true }, path: "/plugins/q" },
              { id: "healthy-plugin", manifest: { stale: false }, path: "/plugins/h" },
            ],
            validateManifest: validUnlessStale,
            getPluginStartupHolds: async () => ({
              skipUserPlugins: false,
              heldPluginIds: new Set(["quarantined-plugin"]),
            }),
          })
        )
        await expect(probes.plugins()).resolves.toEqual({ ok: true })

        const withOtherBroken = createRecoveryProbes(
          healthyDeps({
            listPluginManifests: async () => [
              { id: "quarantined-plugin", manifest: { stale: true }, path: "/plugins/q" },
              { id: "other-broken", manifest: { stale: true }, path: "/plugins/o" },
            ],
            validateManifest: validUnlessStale,
            getPluginStartupHolds: async () => ({
              skipUserPlugins: false,
              heldPluginIds: new Set(["quarantined-plugin"]),
            }),
          })
        )
        await expect(withOtherBroken.plugins()).resolves.toEqual({
          ok: false,
          reasonCode: "plugins.manifest_invalid",
        })
      })
    })
  })

  describe("sidecar", () => {
    it("fails when the sidecar reports not ready", async () => {
      const probes = createRecoveryProbes(
        healthyDeps({ getSidecarStatus: async () => ({ ready: false }) })
      )
      await expect(probes.sidecar()).resolves.toEqual({
        ok: false,
        reasonCode: "sidecar.not_ready",
      })
    })
  })

  describe("connectors", () => {
    it("fails when persisted state references an adapter this build does not have", async () => {
      const probes = createRecoveryProbes(
        healthyDeps({ listReferencedConnectorAdapterIds: async () => ["lark", "removed-adapter"] })
      )
      await expect(probes.connectors()).resolves.toEqual({
        ok: false,
        reasonCode: "connectors.adapter_missing",
      })
    })

    it("passes when nothing is configured", async () => {
      const probes = createRecoveryProbes(
        healthyDeps({ listReferencedConnectorAdapterIds: async () => [] })
      )
      await expect(probes.connectors()).resolves.toEqual({ ok: true })
    })
  })

  describe("workflow and external agents", () => {
    it("fails on an unreadable workflow row", async () => {
      const probes = createRecoveryProbes(healthyDeps({ listWorkflowIds: async () => ["ok", ""] }))
      await expect(probes.workflow()).resolves.toEqual({
        ok: false,
        reasonCode: "workflow.definition_unreadable",
      })
    })

    it("fails on an unreadable external-agent entry", async () => {
      const probes = createRecoveryProbes(
        healthyDeps({ listExternalAgentIds: async () => [undefined as unknown as string] })
      )
      await expect(probes["external-agent"]()).resolves.toEqual({
        ok: false,
        reasonCode: "external_agent.registry_unreadable",
      })
    })
  })

  describe("runProbe", () => {
    it("turns a thrown probe into a failure rather than an unhandled rejection", async () => {
      await expect(
        runProbe(async () => {
          throw new Error("/Users/alice/secret/path exploded")
        }, "database.probe_threw")
      ).resolves.toEqual({ ok: false, reasonCode: "database.probe_threw" })
    })

    it("does not leak the thrown value into the persisted result", async () => {
      const result = await runProbe(async () => {
        throw new Error("postgres://user:password@host/db")
      }, "plugins.probe_threw")
      expect(JSON.stringify(result)).not.toContain("password")
    })

    it("passes a healthy probe through unchanged", async () => {
      await expect(runProbe(async () => ({ ok: true }), "x")).resolves.toEqual({ ok: true })
    })
  })

  describe("runRecoverySequence", () => {
    it("runs every group in the documented order when all pass", async () => {
      const seen: RecoverySubsystem[] = []
      const steps = await runRecoverySequence(createRecoveryProbes(healthyDeps()), (subsystem) => {
        seen.push(subsystem)
      })
      expect(seen).toEqual([...RECOVERY_ORDER])
      expect(steps.map((step) => step.subsystem)).toEqual([...RECOVERY_ORDER])
      expect(steps.every((step) => step.result.ok)).toBe(true)
    })

    it("measures each probe and each checkpoint write it runs", async () => {
      jest.mocked(measureSpan).mockClear()
      const probes = createRecoveryProbes(
        healthyDeps({ validateManifest: () => ({ valid: false }) })
      )
      await runRecoverySequence(probes, () => {})
      expect(jest.mocked(measureSpan).mock.calls.map(([name]) => name)).toEqual([
        "boot:recovery:database",
        "boot:recovery-checkpoint:database",
        "boot:recovery:plugins",
        "boot:recovery-checkpoint:plugins",
      ])
    })

    it("stops at the first failure instead of reporting downstream symptoms", async () => {
      const probes = createRecoveryProbes(
        healthyDeps({ validateManifest: () => ({ valid: false }) })
      )
      const steps = await runRecoverySequence(probes, () => {})
      expect(steps.map((step) => step.subsystem)).toEqual(["database", "plugins"])
      expect(steps[1].result).toEqual({ ok: false, reasonCode: "plugins.manifest_invalid" })
    })

    it("awaits each result before running the next probe", async () => {
      const order: string[] = []
      const probes = createRecoveryProbes(healthyDeps())
      await runRecoverySequence(probes, async (subsystem) => {
        order.push(`persist:${subsystem}`)
        await Promise.resolve()
      })
      expect(order).toEqual(RECOVERY_ORDER.map((subsystem) => `persist:${subsystem}`))
    })

    it("skips subsystems the operator kept disabled and continues past them", async () => {
      const probes = createRecoveryProbes(
        healthyDeps({ validateManifest: () => ({ valid: false }) })
      )
      const steps = await runRecoverySequence(probes, () => {}, { skip: ["plugins"] })
      expect(steps.map((step) => step.subsystem)).toEqual([
        "database",
        "sidecar",
        "connectors",
        "workflow",
        "external-agent",
      ])
    })

    it("resumes from a named subsystem after a retry", async () => {
      const steps = await runRecoverySequence(createRecoveryProbes(healthyDeps()), () => {}, {
        startAt: "connectors",
      })
      expect(steps.map((step) => step.subsystem)).toEqual([
        "connectors",
        "workflow",
        "external-agent",
      ])
    })

    it("runs the full order when startAt is not a known subsystem", async () => {
      const steps = await runRecoverySequence(createRecoveryProbes(healthyDeps()), () => {}, {
        startAt: "renderer" as RecoverySubsystem,
      })
      expect(steps).toHaveLength(RECOVERY_ORDER.length)
    })

    it("records a thrown probe as that subsystem's failure", async () => {
      const probes = createRecoveryProbes(
        healthyDeps({
          getSidecarStatus: async () => {
            throw new Error("ipc gone")
          },
        })
      )
      const steps = await runRecoverySequence(probes, () => {})
      expect(steps.at(-1)).toEqual({
        subsystem: "sidecar",
        result: { ok: false, reasonCode: PROBE_FALLBACK_REASON.sidecar },
      })
    })
  })

  it("has a distinct fallback reason code for every subsystem", () => {
    const codes = RECOVERY_ORDER.map((subsystem) => PROBE_FALLBACK_REASON[subsystem])
    expect(new Set(codes).size).toBe(RECOVERY_ORDER.length)
    expect(codes.every((code) => code.endsWith(".probe_threw"))).toBe(true)
  })

  describe("parseRecoveryReasonCode", () => {
    it("maps every probe fallback reason code to a known i18n key", () => {
      for (const subsystem of RECOVERY_ORDER) {
        const code = PROBE_FALLBACK_REASON[subsystem]
        const parsed = parseRecoveryReasonCode(code)
        expect(parsed).toEqual({
          kind: "known",
          key: KNOWN_RECOVERY_REASON_CODES[code],
          code,
        })
      }
    })

    it("parses blocked_by.<subsystem> codes into typed subsystem references", () => {
      expect(parseRecoveryReasonCode("blocked_by.plugins")).toEqual({
        kind: "blocked",
        blockedBy: "plugins",
        code: "blocked_by.plugins",
      })
      expect(parseRecoveryReasonCode("blocked_by.external-agent")).toEqual({
        kind: "blocked",
        blockedBy: "external-agent",
        code: "blocked_by.external-agent",
      })
      expect(parseRecoveryReasonCode("blocked_by.external_agent")).toEqual({
        kind: "blocked",
        blockedBy: "external-agent",
        code: "blocked_by.external_agent",
      })
    })

    it("falls back cleanly for missing or unrecognized codes", () => {
      expect(parseRecoveryReasonCode(undefined)).toBeNull()
      expect(parseRecoveryReasonCode("")).toBeNull()
      expect(parseRecoveryReasonCode("blocked_by.not_a_subsystem")).toEqual({
        kind: "unknown",
        code: "blocked_by.not_a_subsystem",
      })
      expect(parseRecoveryReasonCode("custom.future_code")).toEqual({
        kind: "unknown",
        code: "custom.future_code",
      })
    })
  })

  describe("formatRecoverySummary", () => {
    it("formats a compact PII-free summary from recovery state", () => {
      const summary = formatRecoverySummary({
        schemaVersion: 1,
        buildId: "0.14.2-dev",
        mode: "safe",
        unhealthyStarts: [100, 200],
        suspectSubsystem: "plugins",
        suspectReasonCode: "plugins.probe_threw",
        checkpoints: [
          { subsystem: "database", status: "passed" },
          { subsystem: "plugins", status: "failed", reasonCode: "plugins.probe_threw" },
        ],
        rendererReload: {},
        childRestarts: {},
        disabledSubsystems: ["plugins"],
        rendererAlive: true,
        audit: [],
      })
      expect(summary).toContain("build: 0.14.2-dev")
      expect(summary).toContain("mode: safe")
      expect(summary).toContain("unhealthy_starts: 2")
      expect(summary).toContain("suspect: plugins / plugins.probe_threw")
      expect(summary).toContain("disabled: plugins")
      expect(summary).toContain("  - database: passed")
      expect(summary).toContain("  - plugins: failed (plugins.probe_threw)")
    })

    it("handles null state gracefully", () => {
      expect(formatRecoverySummary(null)).toContain("status: unavailable")
    })
  })
})
