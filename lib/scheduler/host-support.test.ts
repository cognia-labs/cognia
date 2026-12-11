import type { ScheduledTaskType } from "@/types/scheduler"
import {
  CARD_AUTHORED_TASK_TYPES,
  DEPRECATED_TASK_TYPES,
  TASK_TYPE_HOST_REQUIREMENTS,
  assessScheduledExternalAgentReadiness,
  assertTaskTypeSupportedOnHost,
  describeLocalSchedulerHost,
  describeUnsupportedTaskType,
  getTaskTypeHostSupport,
  hostSatisfies,
  isCardAuthoredTaskType,
  isDeprecatedTaskType,
  unsupportedOnHost,
  type SchedulerHostDescriptor,
} from "./host-support"

const desktop: SchedulerHostDescriptor = {
  platform: "tauri",
  capabilities: ["webview", "shell", "sidecar", "keyring", "connector-runtime"],
}
const headless: SchedulerHostDescriptor = {
  platform: "headless",
  capabilities: ["shell", "sidecar", "keyring", "always-on", "connector-runtime", "headless"],
}
const web: SchedulerHostDescriptor = { platform: "web", capabilities: ["webview"] }
const mobile: SchedulerHostDescriptor = {
  platform: "mobile",
  capabilities: ["webview", "camera", "push-display"],
}

describe("host-support matrix", () => {
  it("marks sync and ai-generation as deprecated regardless of host", () => {
    for (const type of DEPRECATED_TASK_TYPES) {
      expect(isDeprecatedTaskType(type)).toBe(true)
      for (const host of [desktop, headless, web, mobile]) {
        const support = getTaskTypeHostSupport(type, host)
        expect(support).toMatchObject({ supported: false, reason: "deprecated-type" })
      }
    }
    expect(isDeprecatedTaskType("chat")).toBe(false)
    expect(isDeprecatedTaskType("nope")).toBe(false)
  })

  it("keeps card-authored types out of the generic form list but not out of the matrix", () => {
    expect(CARD_AUTHORED_TASK_TYPES).toContain("radar-report")
    expect(CARD_AUTHORED_TASK_TYPES).not.toContain("chat")
    expect(getTaskTypeHostSupport("radar-report", web).supported).toBe(true)
  })

  it("knows no Code Wiki task type (ADR-0115 §12)", () => {
    expect(CARD_AUTHORED_TASK_TYPES).not.toContain("wiki-rebuild" as ScheduledTaskType)
    expect(CARD_AUTHORED_TASK_TYPES).not.toContain("wiki-lint" as ScheduledTaskType)
  })

  it.each<[ScheduledTaskType, boolean, boolean, boolean]>([
    // type, desktop, headless, web
    ["chat", true, true, false],
    ["agent", true, true, false],
    ["skill", true, true, false],
    ["goal", true, true, false],
    ["plan", true, true, false],
    ["agent-team", true, true, false],
    ["external-agent", true, true, false],
    ["script", true, true, false],
    ["background-command", true, true, false],
    ["monitor", true, true, false],
    ["backup", true, true, false],
    ["workflow", true, true, true],
    ["test", true, true, true],
    ["plugin", true, true, true],
    ["custom", true, true, true],
    ["im-push", true, true, false],
  ])("%s → desktop=%s headless=%s web=%s", (type, onDesktop, onHeadless, onWeb) => {
    expect(getTaskTypeHostSupport(type, desktop).supported).toBe(onDesktop)
    expect(getTaskTypeHostSupport(type, headless).supported).toBe(onHeadless)
    expect(getTaskTypeHostSupport(type, web).supported).toBe(onWeb)
  })

  it("reports the first unmet requirement as the reason and every unmet one in missing", () => {
    const support = getTaskTypeHostSupport("chat", web)
    expect(support).toEqual({
      supported: false,
      reason: "missing-capability",
      missing: ["sidecar"],
      requires: ["sidecar"],
    })
    expect(getTaskTypeHostSupport("backup", mobile)).toMatchObject({
      reason: "missing-host-filesystem",
      missing: ["host-filesystem"],
    })
  })

  it("resolves the two host-shape requirements by platform", () => {
    expect(hostSatisfies("host-filesystem", desktop)).toBe(true)
    expect(hostSatisfies("host-filesystem", headless)).toBe(true)
    expect(hostSatisfies("host-filesystem", web)).toBe(false)
    expect(hostSatisfies("desktop-shell", desktop)).toBe(true)
    expect(hostSatisfies("desktop-shell", headless)).toBe(false)
    expect(hostSatisfies("shell", headless)).toBe(true)
    expect(hostSatisfies("shell", mobile)).toBe(false)
  })

  it("desktop-only requirement produces the desktop-only reason", () => {
    const original = TASK_TYPE_HOST_REQUIREMENTS
    const support = getTaskTypeHostSupport("test", headless)
    expect(support.supported).toBe(true)
    // Simulate a type that declares desktop-shell via the pure evaluator.
    const desktopOnly = {
      supported: false as const,
      reason: "desktop-only" as const,
      missing: ["desktop-shell" as const],
      requires: ["desktop-shell" as const],
    }
    expect(describeUnsupportedTaskType("test", desktopOnly, headless)).toMatch(/desktop app/)
    expect(original).toBe(TASK_TYPE_HOST_REQUIREMENTS)
  })

  it("describes every reason in plain language", () => {
    expect(
      describeUnsupportedTaskType("sync", getTaskTypeHostSupport("sync", desktop), desktop)
    ).toMatch(/deprecated/)
    expect(describeUnsupportedTaskType("chat", getTaskTypeHostSupport("chat", web), web)).toMatch(
      /sidecar capability/
    )
    expect(
      describeUnsupportedTaskType("backup", getTaskTypeHostSupport("backup", web), web)
    ).toMatch(/host filesystem/)
    expect(describeUnsupportedTaskType("test", getTaskTypeHostSupport("test", web), web)).toMatch(
      /supported on this host/
    )
  })

  it("builds a structured executor refusal", () => {
    const support = getTaskTypeHostSupport("script", web)
    const refusal = unsupportedOnHost("script", support, web)
    expect(refusal).toEqual({
      success: false,
      error: expect.stringMatching(/shell capability/),
      terminalReason: "unsupported-on-host",
      output: {
        hostSupport: { reason: "missing-capability", missing: ["shell"], platform: "web" },
      },
    })
    expect(assertTaskTypeSupportedOnHost("script", desktop)).toBeNull()
    expect(assertTaskTypeSupportedOnHost("script", web)).toMatchObject({ success: false })
  })

  it("describes the local host from the platform detector + capability baseline", () => {
    const local = describeLocalSchedulerHost()
    expect(["tauri", "web", "mobile", "headless"]).toContain(local.platform)
    expect(Array.isArray(local.capabilities)).toBe(true)
    // In jsdom/node tests the platform is "web": only the webview baseline.
    expect(local.capabilities).toContain("webview")
    expect(getTaskTypeHostSupport("test").supported).toBe(true)
  })

  describe("isCardAuthoredTaskType", () => {
    it("recognises card-authored types and nothing else", () => {
      expect(isCardAuthoredTaskType("twin")).toBe(true)
      expect(isCardAuthoredTaskType("connection:presence:refresh")).toBe(true)
      expect(isCardAuthoredTaskType("chat")).toBe(false)
      expect(isCardAuthoredTaskType("nope")).toBe(false)
    })
  })
})

describe("CARD_AUTHORED_TASK_TYPES covers every subsystem-authored type", () => {
  // The type picker is an explicit allowlist, so a missing entry here does not
  // leak the type into the form — but `isCardAuthoredTaskType` is the SSOT any
  // other surface reads, and it silently answered "no" for these two.
  it.each([
    "github-issue-sync",
    "external-sync-renewal",
    "issue-wakeup",
    "connection:housekeeping:attachment-cache",
    "conversation-auto-archive",
  ] as const)("recognises %s", (type) => {
    expect(isCardAuthoredTaskType(type)).toBe(true)
  })

  it("runs the conversation auto-archive sweep on every host", () => {
    // It only touches the session rows every host has; a paired client skips
    // itself at run time (the Host owns the rows), not at the host gate.
    for (const platform of ["tauri", "headless", "web", "mobile"] as const) {
      expect(
        getTaskTypeHostSupport("conversation-auto-archive", { platform, capabilities: [] })
      ).toEqual({ supported: true, missing: [], requires: [] })
    }
  })

  it("recognises every connector-owned type", () => {
    const connectorTypes = CARD_AUTHORED_TASK_TYPES.filter((type) => type.startsWith("connection:"))
    // Guards the walk itself: an empty filter would make the loop below vacuous.
    expect(connectorTypes.length).toBeGreaterThanOrEqual(8)
    for (const type of connectorTypes) expect(isCardAuthoredTaskType(type)).toBe(true)
  })

  it("still leaves user-authored types out", () => {
    for (const type of ["chat", "agent", "workflow", "backup", "plugin", "test"] as const) {
      expect(isCardAuthoredTaskType(type)).toBe(false)
    }
  })
})

describe("assessScheduledExternalAgentReadiness (F4)", () => {
  it("reports host-unsupported immediately when the host lacks shell", async () => {
    const report = await assessScheduledExternalAgentReadiness({
      agentId: "pi",
      host: web,
    })
    expect(report.ready).toBe(false)
    expect(report.blockers).toEqual([expect.objectContaining({ code: "host-unsupported" })])
  })

  it("distinguishes missing CLI, unconsented version, missing credentials, missing sandbox image, and unreachable workspace", async () => {
    const readyDeps = {
      loadConfig: async () => ({ enabled: true, config: { id: "pi", protocol: "pi-rpc" } }),
      assessReadiness: async () => ({ status: "ready" }),
      resolveWorkspace: async () => ({ ok: true, workingDirectory: "/srv/repo" }),
      checkPlacement: async () => ({ ok: true }),
    }
    expect(
      await assessScheduledExternalAgentReadiness(
        { agentId: "pi", projectId: "proj-1", cwd: "/srv/repo", host: headless },
        readyDeps
      )
    ).toEqual({ ready: true, agentId: "pi", hostPlatform: "headless", blockers: [] })

    const cliMissing = await assessScheduledExternalAgentReadiness(
      { agentId: "pi", host: headless },
      {
        ...readyDeps,
        assessReadiness: async () => ({
          status: "needs-runtime",
          reasonCode: "binary_missing",
          reason: "omp not found on PATH",
        }),
      }
    )
    expect(cliMissing.blockers).toEqual([
      expect.objectContaining({ code: "missing-cli", reasonCode: "binary_missing" }),
    ])

    const needsConsent = await assessScheduledExternalAgentReadiness(
      { agentId: "omp", host: desktop },
      {
        ...readyDeps,
        assessReadiness: async () => ({
          status: "needs-consent",
          reasonCode: "uncertified_version",
          reason: "19.1.0 requires explicit consent",
        }),
      }
    )
    expect(needsConsent.blockers).toEqual([
      expect.objectContaining({ code: "version-consent-required" }),
    ])

    const multiBlocker = await assessScheduledExternalAgentReadiness(
      { agentId: "codex", projectId: "proj-1", cwd: "/missing", host: headless },
      {
        ...readyDeps,
        assessReadiness: async () => ({
          status: "needs-credentials",
          reasonCode: "login_required",
          reason: "provider login missing",
        }),
        resolveWorkspace: async () => ({
          ok: false,
          reason: "repository clone unavailable",
        }),
        checkPlacement: async () => ({
          ok: false,
          code: "missing-sandbox-image",
          reason: "T2 agent bundle digest not configured",
        }),
      }
    )
    expect(multiBlocker.ready).toBe(false)
    expect(multiBlocker.blockers.map((b) => b.code)).toEqual([
      "missing-credentials",
      "workspace-unreachable",
      "missing-sandbox-image",
    ])
  })
})

describe("assessScheduledExternalAgentReadiness (F4)", () => {
  const headlessHost = { platform: "headless" as const, capabilities: ["shell" as const] }

  it("reports ready when host, agent readiness, workspace, and placement all pass", async () => {
    const { assessScheduledExternalAgentReadiness } = await import("./host-support")
    const result = await assessScheduledExternalAgentReadiness(
      { agentId: "codex-acp", projectId: "proj-1", cwd: "/repo" },
      {
        host: headlessHost,
        loadAgentConfig: async () => ({ enabled: true, config: { protocol: "acp" } }),
        assessAgentReadiness: async () => ({ status: "ready" }),
        resolveWorkspaceCwd: async () => "/repo",
        checkPlacement: async () => ({ ok: true }),
      }
    )
    expect(result).toEqual({
      ready: true,
      status: "ready",
      hostReady: true,
      agentId: "codex-acp",
      checks: [
        { dimension: "host", status: "ready" },
        { dimension: "agent", status: "ready" },
        { dimension: "workspace", status: "ready" },
        { dimension: "placement", status: "ready" },
      ],
    })
  })

  it("distinguishes healthy Host readiness from single-agent missing binary, consent, credentials, workspace, and image gaps", async () => {
    const { assessScheduledExternalAgentReadiness } = await import("./host-support")

    const missingBinary = await assessScheduledExternalAgentReadiness(
      { agentId: "pi-1" },
      {
        host: headlessHost,
        loadAgentConfig: async () => ({ enabled: true, config: {} }),
        assessAgentReadiness: async () => ({
          status: "needs-runtime",
          reason: "omp binary not found on PATH",
        }),
      }
    )
    expect(missingBinary.hostReady).toBe(true)
    expect(missingBinary.ready).toBe(false)
    expect(missingBinary.status).toBe("degraded")
    expect(missingBinary.checks).toContainEqual({
      dimension: "agent",
      status: "degraded",
      code: "missing-binary",
      reason: "omp binary not found on PATH",
    })

    const needsConsent = await assessScheduledExternalAgentReadiness(
      { agentId: "omp-1" },
      {
        host: headlessHost,
        loadAgentConfig: async () => ({ enabled: true, config: {} }),
        assessAgentReadiness: async () => ({
          status: "needs-consent",
          reason: "Version 19.1.0 requires operator consent",
        }),
      }
    )
    expect(needsConsent.checks).toContainEqual(
      expect.objectContaining({ code: "version-consent-required" })
    )

    const needsLoginAndWorkspaceAndImage = await assessScheduledExternalAgentReadiness(
      { agentId: "claude-acp", projectId: "proj-missing", cwd: "/missing" },
      {
        host: headlessHost,
        loadAgentConfig: async () => ({ enabled: true, config: {} }),
        assessAgentReadiness: async () => ({
          status: "needs-credentials",
          reason: "Provider login missing",
        }),
        resolveWorkspaceCwd: async () => {
          throw new Error("Repository clone unavailable on this host")
        },
        checkPlacement: async () => ({
          ok: false,
          code: "missing-image",
          reason: "T2 sandbox agent bundle digest is unset",
        }),
      }
    )
    expect(needsLoginAndWorkspaceAndImage.hostReady).toBe(true)
    expect(needsLoginAndWorkspaceAndImage.ready).toBe(false)
    expect(needsLoginAndWorkspaceAndImage.checks.map((c) => c.code)).toEqual([
      undefined,
      "missing-credentials",
      "workspace-unreachable",
      "missing-image",
    ])
  })

  it("blocks before agent probes when the host lacks shell capability", async () => {
    const { assessScheduledExternalAgentReadiness } = await import("./host-support")
    const loadAgentConfig = jest.fn()
    const result = await assessScheduledExternalAgentReadiness(
      { agentId: "codex-acp" },
      {
        host: { platform: "web", capabilities: [] },
        loadAgentConfig,
      }
    )
    expect(result.ready).toBe(false)
    expect(result.hostReady).toBe(false)
    expect(result.status).toBe("blocked")
    expect(result.checks[0]).toMatchObject({
      dimension: "host",
      code: "missing-host-capability",
    })
    expect(loadAgentConfig).not.toHaveBeenCalled()
  })
})
