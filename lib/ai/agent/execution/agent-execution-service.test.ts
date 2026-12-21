// Authority storage is exercised with real IndexedDB in run-authority.test.ts.
jest.mock("@/lib/execution/run-authority", () => ({
  ...jest.requireActual("@/lib/execution/run-authority"),
  resolveRunAuthority: jest.fn(async () => ({})),
  enforceRunAuthorityOnSendOptions: jest.fn(async () => undefined),
}))
// AgentExecutionService (ADR-0090 Phase 6): rail routing, fail-before-spend,
// explicit-only completion fallback with degradedReason.

import { AGENT_CAPABILITY_IDS } from "@cognia/agent-config-types/agent-execution"

import {
  executeAgentTurn,
  AgentCapabilityUnsatisfiedError,
  AgentHostUnavailableError,
} from "./agent-execution-service"
import { RUNTIME_CAPABILITIES } from "./resolve-agent-execution-spec"

/**
 * A capability the Claude rail serves but the selected host withholds. The rail
 * now serves every capability id, so a static "unserved" probe no longer
 * exists; fail-closed is exercised the way a real host produces it instead: a
 * backend whose `hostCapabilities` lack a capability the policy requires.
 */
const WITHHELD = "steer" as const
const HOST_WITHOUT_WITHHELD = {
  isTauri: true,
  isHeadlessHost: false,
  hostCapabilities: AGENT_CAPABILITY_IDS.filter((capability) => capability !== WITHHELD),
}

const acquireWorkspaceBundle = jest.fn(async () => ({
  bundleId: "bundle-1",
  leases: [
    {
      bundleId: "bundle-1",
      workspaceId: "workspace-1",
      logicalRootId: "primary",
      role: "primary",
      aliasPath: "/isolated",
    },
  ],
}))
const settleWorkspaceBundle = jest.fn(async () => [])
const abortWorkspaceBundle = jest.fn(async () => [])
const workspaceBundleTurnFixture = () => ({
  bundleTurnId: "bundle-turn-1",
  bundleId: "bundle-1",
  run: { runId: "workspace-run-1", executionRoot: "/isolated" },
  runs: [],
  primaryAlias: "/isolated",
  additionalAliases: [],
  settle: settleWorkspaceBundle,
  abort: abortWorkspaceBundle,
})
const openWorkspaceBundleTurnLease = jest.fn(
  async (): Promise<ReturnType<typeof workspaceBundleTurnFixture> | null> =>
    workspaceBundleTurnFixture()
)

const resolveActiveCertification = jest.fn<Promise<unknown>, [unknown]>(async () => undefined)

jest.mock("./certification-store", () => ({
  resolveActiveCertification: (...args: unknown[]) =>
    resolveActiveCertification(...(args as [unknown])),
}))

jest.mock("@/lib/task-workspace/run-lease", () => ({
  openWorkspaceBundleTurnLease: (...args: Parameters<typeof openWorkspaceBundleTurnLease>) =>
    openWorkspaceBundleTurnLease(...args),
}))

const bundleRootsForPath = jest.fn(async (cwd: string) => ({
  roots: [{ logicalRootId: "primary", role: "primary", sourceRoot: cwd }],
}))

jest.mock("@/lib/task-workspace/workspace-provisioning", () => ({
  RUN_PRIMARY_ROOT_ID: "primary",
  bundleRootsForPath: (...args: Parameters<typeof bundleRootsForPath>) =>
    bundleRootsForPath(...args),
}))

jest.mock("@/lib/task-workspace/client", () => ({
  acquireWorkspaceBundle: (...args: Parameters<typeof acquireWorkspaceBundle>) =>
    acquireWorkspaceBundle(...args),
}))

jest.mock("@/lib/ai/agent/agent-executor", () => ({
  runAgentRail: jest.fn(async () => ({
    text: "agent-rail",
    channel: "sidecar",
    toolsAvailable: true,
  })),
  runCompletionRail: jest.fn(async () => ({
    text: "completion-rail",
    channel: "text",
    toolsAvailable: false,
  })),
}))

jest.mock("@/lib/telemetry/events/track-event", () => ({
  trackEvent: jest.fn(async () => undefined),
}))

import { runAgentRail, runCompletionRail } from "@/lib/ai/agent/agent-executor"
import { trackEvent } from "@/lib/telemetry/events/track-event"

const agentRail = runAgentRail as jest.Mock
jest.mock("@/lib/task-workspace/remote-workflow", () => ({ remoteWorkflowSession: jest.fn() }))
it("runs a remote graph reader without acquiring a local directory or allowing other tools", async () => {
  const { remoteWorkflowSession } = await import("@/lib/task-workspace/remote-workflow")
  const scope = jest.mocked(remoteWorkflowSession)
  const check = jest.fn(async () => undefined)
  scope.mockReturnValue({ check } as never)
  try {
    const reader = "mcp__cognia-plugin-tools__wf_read_graph"
    await executeAgentTurn(
      "inspect",
      {
        toolsEnabled: true,
        cwd: "/not-a-workspace",
        allowedTools: [reader, "Bash"],
        isDispatchedSubagent: true,
        approvalRoute: {
          runId: "job",
          parentSessionId: "parent",
          subagentId: "designer",
          backgrounded: false,
        },
        executionIdentity: { runId: "execution:job:job" },
      },
      { isTauri: false, isHeadlessHost: true }
    )
    expect(agentRail.mock.calls[0][1].cwd).toBeUndefined()
    expect(agentRail.mock.calls[0][1].allowedTools).toEqual([reader])
    expect(acquireWorkspaceBundle).not.toHaveBeenCalled()
  } finally {
    scope.mockReset()
  }
})
const completionRail = runCompletionRail as jest.Mock

beforeEach(() => {
  jest.clearAllMocks()
  resolveActiveCertification.mockResolvedValue(undefined)
  acquireWorkspaceBundle.mockResolvedValue({
    bundleId: "bundle-1",
    leases: [
      {
        bundleId: "bundle-1",
        workspaceId: "workspace-1",
        logicalRootId: "primary",
        role: "primary",
        aliasPath: "/isolated",
      },
    ],
  })
  openWorkspaceBundleTurnLease.mockResolvedValue({
    bundleTurnId: "bundle-turn-1",
    bundleId: "bundle-1",
    run: { runId: "workspace-run-1", executionRoot: "/isolated" },
    runs: [],
    primaryAlias: "/isolated",
    additionalAliases: [],
    settle: settleWorkspaceBundle,
    abort: abortWorkspaceBundle,
  })
})

it("routes an intentional completion (toolsEnabled absent) to the completion rail and stamps the spec", async () => {
  const result = await executeAgentTurn(
    "p",
    { model: "claude-opus-4-8" },
    { isTauri: true, isHeadlessHost: false }
  )
  expect(completionRail).toHaveBeenCalledTimes(1)
  expect(agentRail).not.toHaveBeenCalled()
  expect(result.text).toBe("completion-rail")
  expect(result.runtime).toBe("claude-agent-sdk")
  expect(result.routeKind).toBe("direct")
  expect(result.executionFingerprint).toEqual(expect.any(String))
  expect(result.degradedReason).toBeUndefined()
})

it("routes a tool-enabled run on a Tauri host to the agent rail", async () => {
  const result = await executeAgentTurn(
    "p",
    { toolsEnabled: true },
    { isTauri: true, isHeadlessHost: false }
  )
  expect(agentRail).toHaveBeenCalledTimes(1)
  expect(completionRail).not.toHaveBeenCalled()
  expect(result.channel).toBe("sidecar")
  // Legacy toolsEnabled:true without explicit policy is a migrated mapping.
  expect(result.legacyMigrated).toBe(true)
})

it.each(["ready", "failed"] as const)(
  "forwards all independent executor stops to the workspace on %s",
  async (state) => {
    let firstStopped!: () => void
    let secondStopped!: () => void
    const stopped = new Promise<void>((resolve) => {
      firstStopped = resolve
    })
    const otherStop = new Promise<void>((resolve) => {
      secondStopped = resolve
    })
    const observe = jest.fn()
    agentRail.mockImplementationOnce(async (_prompt, config) => {
      config.onExecutorStarted?.(stopped)
      config.onExecutorStarted?.(otherStop)
      if (state === "failed") throw new Error("capture timed out")
      return { text: "done", channel: "sidecar", toolsAvailable: true }
    })
    const result = executeAgentTurn(
      "work",
      {
        cwd: "/repo",
        toolsEnabled: true,
        onExecutorStarted: observe,
      },
      { isTauri: true, isHeadlessHost: false }
    )
    if (state === "failed") {
      await expect(result).rejects.toThrow("capture timed out")
      expect(abortWorkspaceBundle).toHaveBeenCalledWith(expect.any(Promise))
    } else {
      await result
      expect(settleWorkspaceBundle).toHaveBeenCalledWith("ready", expect.any(Promise))
    }
    expect(observe).toHaveBeenCalledWith(stopped)
    expect(observe).toHaveBeenCalledWith(otherStop)
    const proof =
      state === "failed"
        ? (abortWorkspaceBundle.mock.calls[0] as unknown as [Promise<void>])[0]
        : (settleWorkspaceBundle.mock.calls[0] as unknown as [string, Promise<void>])[1]
    let allStopped = false
    void proof.then(() => {
      allStopped = true
    })
    secondStopped()
    await Promise.resolve()
    await Promise.resolve()
    expect(allStopped).toBe(false)
    firstStopped()
    await proof
    expect(allStopped).toBe(true)
    expect(openWorkspaceBundleTurnLease).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(String),
      expect.objectContaining({ executorStopRequired: true })
    )
  }
)

it("treats a headless agent host as a real host (no isTauri dependence)", async () => {
  await executeAgentTurn("p", { toolsEnabled: true }, { isTauri: false, isHeadlessHost: true })
  expect(agentRail).toHaveBeenCalledTimes(1)
  expect(completionRail).not.toHaveBeenCalled()
})

it("degrades to completion only under the explicit legacy fallback policy, carrying degradedReason", async () => {
  const result = await executeAgentTurn(
    "p",
    { toolsEnabled: true },
    { isTauri: false, isHeadlessHost: false }
  )
  expect(agentRail).not.toHaveBeenCalled()
  expect(completionRail).toHaveBeenCalledTimes(1)
  expect(result.degradedReason).toBe("legacy-completion-fallback")
  expect(result.legacyMigrated).toBe(true)
})

it("fails closed (AgentHostUnavailableError) when no host exists and fallback is forbidden", async () => {
  await expect(
    executeAgentTurn(
      "p",
      { toolsEnabled: true },
      { isTauri: false, isHeadlessHost: false, prohibitCompletionFallback: true }
    )
  ).rejects.toBeInstanceOf(AgentHostUnavailableError)
  expect(agentRail).not.toHaveBeenCalled()
  expect(completionRail).not.toHaveBeenCalled()
})

it("fails closed on requireTools with no host (no-fallback mapping)", async () => {
  await expect(
    executeAgentTurn(
      "p",
      { toolsEnabled: true },
      { isTauri: false, isHeadlessHost: false },
      { requireTools: true }
    )
  ).rejects.toBeInstanceOf(AgentHostUnavailableError)
  expect(completionRail).not.toHaveBeenCalled()
})

it("fails BEFORE any rail spend when a hard-required capability is unsatisfied", async () => {
  await expect(
    executeAgentTurn("p", { toolsEnabled: true }, HOST_WITHOUT_WITHHELD, {
      policy: { requires: [WITHHELD] },
    })
  ).rejects.toBeInstanceOf(AgentCapabilityUnsatisfiedError)
  expect(agentRail).not.toHaveBeenCalled()
  expect(completionRail).not.toHaveBeenCalled()
  // Fail-before-spend also means no "resolved" telemetry for a rejected turn.
  expect(trackEvent).not.toHaveBeenCalledWith("agent.execution.resolved", expect.anything())
})

it("emits agent.execution.resolved with surface/runtime/route enums only", async () => {
  await executeAgentTurn(
    "p",
    { toolsEnabled: true },
    { isTauri: true, isHeadlessHost: false },
    { surface: "workflow-agent-turn" }
  )
  expect(trackEvent).toHaveBeenCalledWith("agent.execution.resolved", {
    surface: "workflow-agent-turn",
    runtime: "claude-agent-sdk",
    routeKind: "direct",
    executionKind: "agent",
    legacyMigrated: true,
  })
})

it("openAgentSession returns a handle bound to ONE frozen spec (capability gates included)", async () => {
  const { openAgentSession } = await import("./agent-execution-service")
  const { handle, spec } = await openAgentSession({
    sessionId: "s-42",
    environment: { isTauri: true, isHeadlessHost: false },
    legacy: { toolsEnabled: true, modelId: "claude-opus-4-8" },
  })
  expect(handle.sessionId).toBe("s-42")
  expect(handle.spec).toBe(spec)
  expect(spec.identity.sessionId).toBe("s-42")
  expect(spec.runtimeAdapter).toBe("claude-agent-sdk")
  // The handle's frozen bindings come from THIS resolution.
  await expect(handle.setModel("some-other-model")).rejects.toThrow(/frozen bindings/)
})

it("openAgentSession fails closed on unsatisfied hard capabilities before creating a handle", async () => {
  const { openAgentSession } = await import("./agent-execution-service")
  await expect(
    openAgentSession({
      sessionId: "s-43",
      environment: HOST_WITHOUT_WITHHELD,
      legacy: { toolsEnabled: true },
      options: { policy: { requires: [WITHHELD] } },
    })
  ).rejects.toBeInstanceOf(AgentCapabilityUnsatisfiedError)
})

it("passes the accepted active certification into the single resolver", async () => {
  resolveActiveCertification.mockResolvedValueOnce({
    accepted: true,
    certifiedPath: {
      recordRef: "bundle-a:path-a",
      evidence: "cognia-verified",
      suiteVersion: "1",
      disabledOptional: ["compaction"],
    },
  })

  const { openAgentSession } = await import("./agent-execution-service")
  const { spec } = await openAgentSession({
    sessionId: "s-certified",
    environment: { isTauri: true, isHeadlessHost: false },
    legacy: {
      providerId: "anthropic",
      modelId: "claude-opus-4-8",
      toolsEnabled: true,
    },
    options: {
      policy: {
        runtimePolicy: "auto",
        deploymentRef: "conf-anthropic",
        routePolicy: "direct",
        prefers: ["compaction"],
      },
    },
  })

  expect(resolveActiveCertification).toHaveBeenCalledTimes(1)
  expect(spec.compatibility).toEqual({
    evidence: "cognia-verified",
    recordRef: "bundle-a:path-a",
    suiteVersion: "1",
  })
  expect(spec.capabilities.disabledOptional).toContain("compaction")
})

it("fails before spend when the active certification health gate blocks a hard requirement", async () => {
  const required = RUNTIME_CAPABILITIES["claude-agent-sdk"][0]
  resolveActiveCertification.mockResolvedValueOnce({
    accepted: false,
    reasons: [`required capability ${required} is unknown`],
    blockedRequired: [required],
  })

  await expect(
    executeAgentTurn(
      "p",
      { provider: "anthropic", toolsEnabled: true },
      { isTauri: true, isHeadlessHost: false },
      {
        policy: {
          runtimePolicy: "auto",
          deploymentRef: "conf-anthropic",
          routePolicy: "direct",
          requires: [required],
        },
      }
    )
  ).rejects.toBeInstanceOf(AgentCapabilityUnsatisfiedError)
  expect(agentRail).not.toHaveBeenCalled()
  expect(completionRail).not.toHaveBeenCalled()
})

it("resolves the authoritative spec for a config without running any rail", async () => {
  const { resolveAgentExecutionSpecForConfig } = await import("./agent-execution-service")
  const resolution = await resolveAgentExecutionSpecForConfig(
    { provider: "anthropic", model: "claude-opus-4-8", toolsEnabled: true },
    { isTauri: true, isHeadlessHost: false }
  )

  expect(resolution.spec.runtimeAdapter).toBe("claude-agent-sdk")
  expect(resolution.spec.executionKind).toBe("agent")
  // The point of this entry point: a caller can inspect the frozen decision
  // (the connector runtime reminting a gateway ticket) without spending a turn.
  expect(agentRail).not.toHaveBeenCalled()
  expect(completionRail).not.toHaveBeenCalled()
})

it("resolves the same spec executeAgentTurn would use, so the two cannot disagree", async () => {
  const { resolveAgentExecutionSpecForConfig } = await import("./agent-execution-service")
  const config = { sessionId: "s-parity", toolsEnabled: true } as const
  const resolved = await resolveAgentExecutionSpecForConfig(config, {
    isTauri: true,
    isHeadlessHost: false,
  })
  const executed = await executeAgentTurn(config.sessionId, config, {
    isTauri: true,
    isHeadlessHost: false,
  })

  expect(executed.executionFingerprint).toBe(resolved.spec.executionFingerprint)
})

it("threads the caller session id into the resolved identity fingerprint deterministically", async () => {
  const a = await executeAgentTurn(
    "p",
    { sessionId: "s-1", toolsEnabled: true },
    { isTauri: true, isHeadlessHost: false }
  )
  const b = await executeAgentTurn(
    "p",
    { sessionId: "s-1", toolsEnabled: true },
    { isTauri: true, isHeadlessHost: false }
  )
  expect(a.executionFingerprint).toBe(b.executionFingerprint)
})

it("runs managed filesystem work through one Registry Bundle Turn", async () => {
  const result = await executeAgentTurn(
    "p",
    { sessionId: "session-1", cwd: "/repo", toolsEnabled: true },
    { isTauri: true, isHeadlessHost: false },
    {
      surface: "workflow-agent-turn",
      identity: { runId: "execution-1", attemptId: "attempt-1", turnId: "turn-1" },
      taskWorkspace: { enabled: true, agentId: "workflow-agent", agentKind: "workflow" },
    }
  )

  expect(acquireWorkspaceBundle).toHaveBeenCalledWith({
    ownerType: "session",
    ownerRef: "session-1",
    environmentKind: "managed",
    base: { kind: "remoteDefault" },
    roots: [
      {
        logicalRootId: "primary",
        role: "primary",
        sourceRoot: "/repo",
      },
    ],
  })
  expect(openWorkspaceBundleTurnLease).toHaveBeenCalledWith(
    expect.objectContaining({ bundleId: "bundle-1" }),
    "primary",
    expect.objectContaining({
      workspaceRoot: "/repo",
      runId: "execution-1",
      attemptId: "attempt-1",
      surface: "workflow-agent-turn",
      base: { kind: "remoteDefault" },
    })
  )
  expect(agentRail).toHaveBeenCalledWith("p", expect.objectContaining({ cwd: "/isolated" }))
  expect(settleWorkspaceBundle).toHaveBeenCalledWith("ready")
  expect(result.taskWorkspaceRunId).toBe("workspace-run-1")
  expect(result.trackingUnavailable).toBeUndefined()
})

it("places no local checkout for a run in a remote folder, whatever local roots it was handed", async () => {
  // ADR-0082 D1.2: the folder is on the SSH host; a local root would lease
  // and track a directory on this desktop instead.
  const remoteWorkspace = { kind: "ssh" as const, profileId: "ssh-1", remoteRoot: "/srv/app" }
  await executeAgentTurn(
    "p",
    {
      sessionId: "session-1",
      cwd: "/repo",
      additionalDirectories: ["/other"],
      remoteWorkspace,
      toolsEnabled: true,
    },
    { isTauri: true, isHeadlessHost: false },
    {
      surface: "workflow-agent-turn",
      identity: { runId: "execution-1", attemptId: "attempt-1", turnId: "turn-1" },
      taskWorkspace: { enabled: true, agentId: "workflow-agent", agentKind: "workflow" },
    }
  )

  expect(bundleRootsForPath).not.toHaveBeenCalled()
  expect(acquireWorkspaceBundle).not.toHaveBeenCalled()
  expect(openWorkspaceBundleTurnLease).not.toHaveBeenCalled()
  const config = agentRail.mock.calls[0][1]
  expect(config).toMatchObject({ remoteWorkspace, sessionId: "session-1" })
  expect(config).not.toHaveProperty("cwd")
  expect(config).not.toHaveProperty("additionalDirectories")
})

it("mounts the workspace's other repositories and hands their task copies to the run", async () => {
  bundleRootsForPath.mockResolvedValueOnce({
    provisioningSource: "/repo",
    provisioning: { sparsePaths: ["apps/web"] },
    roots: [
      { logicalRootId: "primary", role: "primary", sourceRoot: "/repo" },
      {
        logicalRootId: "repo-sdk",
        role: "additional",
        sourceRoot: "/sdk",
        provisioning: { sparsePaths: ["src"] },
      },
    ],
  } as never)
  openWorkspaceBundleTurnLease.mockResolvedValueOnce({
    ...workspaceBundleTurnFixture(),
    additionalAliases: ["/isolated-sdk"] as never[],
  })

  await executeAgentTurn(
    "p",
    { sessionId: "session-1", cwd: "/repo", toolsEnabled: true },
    { isTauri: true, isHeadlessHost: false },
    {
      surface: "workflow-agent-turn",
      identity: { runId: "execution-1", attemptId: "attempt-1", turnId: "turn-1" },
      taskWorkspace: { enabled: true, agentId: "workflow-agent", agentKind: "workflow" },
    }
  )

  expect(bundleRootsForPath).toHaveBeenCalledWith("/repo")
  expect(acquireWorkspaceBundle).toHaveBeenCalledWith(
    expect.objectContaining({
      provisioningSource: "/repo",
      provisioning: { sparsePaths: ["apps/web"] },
      roots: [
        { logicalRootId: "primary", role: "primary", sourceRoot: "/repo" },
        expect.objectContaining({ logicalRootId: "repo-sdk", sourceRoot: "/sdk" }),
      ],
    })
  )
  expect(agentRail).toHaveBeenCalledWith(
    "p",
    expect.objectContaining({ cwd: "/isolated", additionalDirectories: ["/isolated-sdk"] })
  )
})

it("cancels a session's checkout when its turn is aborted", async () => {
  const controller = new AbortController()
  await executeAgentTurn(
    "p",
    { sessionId: "session-1", cwd: "/repo", toolsEnabled: true, abortSignal: controller.signal },
    { isTauri: true, isHeadlessHost: false },
    {
      surface: "workflow-agent-turn",
      identity: { runId: "execution-1", attemptId: "attempt-1", turnId: "turn-1" },
      taskWorkspace: { enabled: true, agentId: "workflow-agent", agentKind: "workflow" },
    }
  )

  expect(acquireWorkspaceBundle).toHaveBeenCalledWith(
    expect.objectContaining({ ownerRef: "session-1" }),
    { signal: controller.signal }
  )
})

it("leaves an unbound turn's checkout to the deadline, since its owner is shared", async () => {
  await executeAgentTurn(
    "p",
    { cwd: "/repo", toolsEnabled: true, abortSignal: new AbortController().signal },
    { isTauri: true, isHeadlessHost: false },
    {
      surface: "workflow-agent-turn",
      identity: { runId: "execution-1", attemptId: "attempt-1", turnId: "turn-1" },
      taskWorkspace: { enabled: true, agentId: "workflow-agent", agentKind: "workflow" },
    }
  )

  const calls = acquireWorkspaceBundle.mock.calls as unknown[][]
  expect(calls.at(-1)?.[0]).toEqual(expect.objectContaining({ ownerRef: "session-unbound" }))
  expect(calls.at(-1)).toHaveLength(1)
})

it("fails closed before agent execution when the Registry cannot open a Bundle Turn", async () => {
  openWorkspaceBundleTurnLease.mockResolvedValueOnce(null)

  await expect(
    executeAgentTurn(
      "p",
      { sessionId: "session-1", cwd: "/repo", toolsEnabled: true },
      { isTauri: true, isHeadlessHost: false },
      {
        surface: "workflow-agent-turn",
        identity: { runId: "execution-1", attemptId: "attempt-1" },
        taskWorkspace: { enabled: true, agentId: "workflow-agent", agentKind: "workflow" },
      }
    )
  ).rejects.toThrow("Registry did not return an Agent Bundle Turn execution root")
  expect(agentRail).not.toHaveBeenCalled()
})

it("aborts the whole Bundle Turn when the managed agent rail fails", async () => {
  agentRail.mockRejectedValueOnce(new Error("agent rail failed"))

  await expect(
    executeAgentTurn(
      "p",
      { sessionId: "session-1", cwd: "/repo", toolsEnabled: true },
      { isTauri: true, isHeadlessHost: false },
      {
        surface: "workflow-agent-turn",
        identity: { runId: "execution-1", attemptId: "attempt-1" },
        taskWorkspace: { enabled: true, agentId: "workflow-agent", agentKind: "workflow" },
      }
    )
  ).rejects.toThrow("agent rail failed")

  expect(abortWorkspaceBundle).toHaveBeenCalledTimes(1)
  expect(settleWorkspaceBundle).not.toHaveBeenCalled()
})

describe("execution-handle path is live (CLAUDE.md working rule 7)", () => {
  it("has the production callers its docblock names", async () => {
    // Rule 7: a dormancy label must be pinned by a test, so that wiring a real
    // caller forces the label to be removed in the same change. That guard was
    // here and it worked — `openAgentSession`/`createAgentExecutionHandle`
    // gained callers in Chat and the TUI while still carrying an
    // "INTENTIONALLY DORMANT until Phase 7" docblock. The label is gone now, so
    // this asserts the inverse: the path IS wired, and stays wired.
    const { execFileSync } = await import("node:child_process")
    const out = execFileSync(
      "git",
      [
        "grep",
        "-l",
        "-E",
        "openAgentSession|createAgentExecutionHandle",
        "--",
        "*.ts",
        "*.tsx",
        ":!*.test.ts",
        ":!*.test.tsx",
      ],
      { encoding: "utf8", cwd: process.cwd() }
    )

    const callers = out
      .split("\n")
      .filter(Boolean)
      // The two files that DEFINE the path are not callers of it.
      .filter(
        (f) =>
          !f.endsWith("lib/ai/agent/execution/agent-execution-service.ts") &&
          !f.endsWith("lib/ai/agent/execution/agent-execution-handle.ts")
      )

    expect(callers).toContain("hooks/chat/agent-chat-send.ts")
    expect(callers).toContain("cli/src/tui/hooks/useAgentSession.tsx")
  })
})

it("treats a paired companion host as a real host: the rail runs on the host's sidecar", async () => {
  // A phone or browser paired to a Host reaches `agent_send` over the companion
  // transport. Before `pairedHost` existed this environment was a host-less
  // web renderer and the turn silently ran as a tool-less completion.
  await executeAgentTurn(
    "p",
    { toolsEnabled: true },
    { isTauri: false, isHeadlessHost: false, pairedHost: true }
  )
  expect(agentRail).toHaveBeenCalledTimes(1)
  expect(completionRail).not.toHaveBeenCalled()
})

jest.mock("@/lib/db/sessions", () => ({ getSession: jest.fn(async () => undefined) }))
jest.mock("@/lib/plugin/vscode-shim/chat-participant-registry", () => ({
  resolveVscodeChatParticipant: jest.fn(async (characterId: string) => ({
    characterId,
    pluginId: "ext",
    participantId: "helper",
    generation: "g1",
  })),
}))
jest.mock("@/lib/plugin/vscode-shim/chat-turn", () => ({
  runVscodeChatAgentTurn: jest.fn(async () => ({
    text: "participant reply",
    channel: "sidecar",
    toolsAvailable: false,
  })),
}))

it("routes a participant with its own frozen runtime and refuses hard tools before execution", async () => {
  const { runVscodeChatAgentTurn } = await import("@/lib/plugin/vscode-shim/chat-turn")
  const config = { characterId: "vscode-chat:ext:helper" }
  const result = await executeAgentTurn("hello", config, { isTauri: true, isHeadlessHost: false })
  expect(result).toEqual(
    expect.objectContaining({
      text: "participant reply",
      runtime: "vscode-chat",
      toolsAvailable: false,
    })
  )
  expect(agentRail).not.toHaveBeenCalled()
  expect(completionRail).not.toHaveBeenCalled()
  jest.mocked(runVscodeChatAgentTurn).mockClear()
  await expect(
    executeAgentTurn(
      "hello",
      config,
      { isTauri: true, isHeadlessHost: false },
      { requireTools: true }
    )
  ).rejects.toBeInstanceOf(AgentCapabilityUnsatisfiedError)
  expect(runVscodeChatAgentTurn).not.toHaveBeenCalled()
  await expect(
    executeAgentTurn(
      "hello",
      { ...config, permissionCeiling: {} as never },
      { isTauri: true, isHeadlessHost: false }
    )
  ).rejects.toThrow("permission contract")
})

it("recognizes a session-owned participant and never falls back when it is unavailable", async () => {
  const { getSession } = await import("@/lib/db/sessions")
  const { resolveVscodeChatParticipant } =
    await import("@/lib/plugin/vscode-shim/chat-participant-registry")
  jest
    .mocked(getSession)
    .mockResolvedValueOnce({ id: "persistent", characterId: "vscode-chat:ext:helper" } as never)
  const result = await executeAgentTurn(
    "hello",
    { sessionId: "persistent" },
    { isTauri: true, isHeadlessHost: false }
  )
  expect(result.runtime).toBe("vscode-chat")
  expect(resolveVscodeChatParticipant).toHaveBeenCalledWith("vscode-chat:ext:helper")
  jest.mocked(resolveVscodeChatParticipant).mockRejectedValueOnce(new Error("participant disabled"))
  await expect(
    executeAgentTurn(
      "hello",
      { characterId: "vscode-chat:ext:helper" },
      { isTauri: true, isHeadlessHost: false },
      { policy: { fallbackPolicy: "completion" } }
    )
  ).rejects.toThrow("participant disabled")
  expect(agentRail).not.toHaveBeenCalled()
  expect(completionRail).not.toHaveBeenCalled()
})

jest.mock("@/lib/db/settings", () => ({
  getSettings: jest.fn(async () => ({ permissionMode: "default", sandboxDefaultEnabled: false })),
}))
jest.mock("@/lib/db/characters", () => ({ resolveCharacterById: jest.fn(async () => undefined) }))
it.each([{ permissionMode: "plan" }, { sandboxEnabled: true }])(
  "refuses persistent participant session authority %j before extension execution",
  async (authority) => {
    const { getSession } = await import("@/lib/db/sessions")
    const { resolveVscodeChatParticipant } =
      await import("@/lib/plugin/vscode-shim/chat-participant-registry")
    jest.mocked(getSession).mockResolvedValueOnce({
      id: "persistent",
      characterId: "vscode-chat:ext:helper",
      ...authority,
    } as never)
    await expect(
      executeAgentTurn(
        "hello",
        { sessionId: "persistent" },
        { isTauri: true, isHeadlessHost: false }
      )
    ).rejects.toThrow("permission or sandbox contract")
    expect(resolveVscodeChatParticipant).not.toHaveBeenCalled()
    expect(agentRail).not.toHaveBeenCalled()
    expect(completionRail).not.toHaveBeenCalled()
  }
)
it("refuses application sandbox defaults for background participants", async () => {
  const { getSettings } = await import("@/lib/db/settings")
  jest.mocked(getSettings).mockResolvedValueOnce({ sandboxDefaultEnabled: true } as never)
  await expect(
    executeAgentTurn(
      "hello",
      { characterId: "vscode-chat:ext:helper" },
      { isTauri: true, isHeadlessHost: false }
    )
  ).rejects.toThrow("permission or sandbox contract")
  expect(agentRail).not.toHaveBeenCalled()
  expect(completionRail).not.toHaveBeenCalled()
})

it.each([
  { permissionMode: "plan" },
  { sandboxEnabled: true },
  { systemPrompt: "User policy" },
  { allowedTools: ["Read"] },
  { skillIds: ["skill-1"] },
  { mcpServerIds: ["server-1"] },
])(
  "refuses unsupported persisted participant profile fields %j before activation",
  async (fields) => {
    const { resolveCharacterById } = await import("@/lib/db/characters")
    const { resolveVscodeChatParticipant } =
      await import("@/lib/plugin/vscode-shim/chat-participant-registry")
    jest
      .mocked(resolveCharacterById)
      .mockResolvedValueOnce({ id: "vscode-chat:ext:helper", ...fields } as never)
    await expect(
      executeAgentTurn(
        "hello",
        { characterId: "vscode-chat:ext:helper" },
        { isTauri: true, isHeadlessHost: false }
      )
    ).rejects.toThrow("permission or sandbox contract")
    expect(resolveVscodeChatParticipant).not.toHaveBeenCalled()
  }
)

it("threads a caller-held Host run through intentional and degraded completions", async () => {
  for (const toolsEnabled of [false, true]) {
    await executeAgentTurn(
      "owned",
      { toolsEnabled },
      { isTauri: false, isHeadlessHost: false },
      { identity: { runId: "host-owner", sessionId: "host-session" } }
    )
    expect(completionRail).toHaveBeenLastCalledWith(
      "owned",
      expect.objectContaining({
        executionIdentity: { runId: "host-owner", sessionId: "host-session" },
      })
    )
  }
})
