// AgentExecutionService (ADR-0090) — the SINGLE entry every caller
// funnels through. It is not optional and has no legacy sibling.
//
// Not a parallel implementation: the rails ARE the bodies executeAgent always
// ran (`runAgentRail` / `runCompletionRail`, exported from agent-executor) and
// the external rail is the existing ExternalAgentManager. What this service
// adds is authority: one resolver decision, fail-closed hard capabilities
// (fail-before-spend), explicit-only completion fallback carrying
// `degradedReason`, and a persisted secret-free decision trace.

import type {
  AgentCapabilityId,
  AgentExecutionIdentity,
  AgentExecutionPolicy,
  AgentExecutionSurface,
} from "@cognia/agent-config-types/agent-execution"

import type { ExecuteAgentConfig, ExecuteAgentResult } from "@/lib/ai/agent/agent-executor"
import { trackEvent } from "@/lib/telemetry/events/track-event"

import {
  resolveAgentExecutionSpec,
  type AgentExecutionEnvironment,
} from "./resolve-agent-execution-spec"
import { agentHostAvailable } from "./host-environment"
import { resolveActiveCertification } from "./certification-store"

export class AgentCapabilityUnsatisfiedError extends Error {
  readonly missing: AgentCapabilityId[]

  constructor(missing: AgentCapabilityId[]) {
    super(
      `agent execution failed closed: required capabilities not satisfied by the resolved runtime: ${missing.join(", ")}`
    )
    this.name = "AgentCapabilityUnsatisfiedError"
    this.missing = missing
  }
}

export class AgentHostUnavailableError extends Error {
  constructor(hostRef: string) {
    super(
      `agent execution failed closed: host "${hostRef}" is unavailable and the execution policy forbids completion fallback`
    )
    this.name = "AgentHostUnavailableError"
  }
}

export type AgentExecutionServiceResult = ExecuteAgentResult & {
  runtime?: string
  routeKind?: "gateway" | "direct"
  executionFingerprint?: string
  degradedReason?:
    | "sidecar-unavailable"
    | "host-unavailable"
    | "legacy-completion-fallback"
    | "external-agent-unavailable"
  legacyMigrated?: boolean
  taskWorkspaceRunId?: string
  trackingUnavailable?: boolean
}

export interface AgentExecutionTaskWorkspaceOptions {
  enabled: boolean
  agentId: string
  agentKind: string
  taskId?: string
  parentRunId?: string
  executionRunId?: string
  traceSpanId?: string
  trackingPolicy?: import("@/lib/task-workspace/types").ResourceTrackingPolicy
}

export interface AgentExecutionTurnOptions {
  /** Which caller surface is executing (telemetry + trace). */
  surface?: AgentExecutionSurface
  /** Explicit execution policy (wins over legacy-signal mapping). */
  policy?: Partial<AgentExecutionPolicy>
  /** Legacy hard-tools signal (workflow agent.turn `requireTools`). */
  requireTools?: boolean
  /** Caller-known identity (sessionId/runId/…); deterministic placeholders otherwise. */
  identity?: Partial<AgentExecutionIdentity>
  /** Filesystem tracking policy for Cognia-managed execution surfaces. */
  taskWorkspace?: AgentExecutionTaskWorkspaceOptions
}

async function resolveExecution(
  config: ExecuteAgentConfig,
  environment: AgentExecutionEnvironment,
  options: AgentExecutionTurnOptions | undefined,
  flags: Awaited<ReturnType<(typeof import("./feature-flags"))["getAgentExecutionFlags"]>>
) {
  const session = config.sessionId
    ? await (await import("@/lib/db/sessions")).getSession(config.sessionId)
    : undefined
  const characterId = config.characterId ?? session?.characterId
  if (characterId?.startsWith("vscode-chat:")) {
    const [{ getSettings }, { resolveCharacterById }, { resolveTurnAuthority }] = await Promise.all(
      [
        import("@/lib/db/settings"),
        import("@/lib/db/characters"),
        import("@/lib/agent/composition/turn-agent-mode"),
      ]
    )
    const [appSettings, character] = await Promise.all([
      getSettings(),
      resolveCharacterById(characterId),
    ])
    const authority = resolveTurnAuthority({ session, character, appSettings })
    if (
      (authority.permissionMode && authority.permissionMode !== "default") ||
      authority.sandboxEnabled ||
      character?.systemPrompt?.trim() ||
      character?.allowedTools?.length ||
      character?.skillIds?.length ||
      character?.mcpServerIds?.length
    ) {
      throw new Error(
        "Chat participant cannot satisfy the session's permission or sandbox contract"
      )
    }
  }
  const participant = characterId?.startsWith("vscode-chat:")
    ? await (
        await import("@/lib/plugin/vscode-shim/chat-participant-registry")
      ).resolveVscodeChatParticipant(characterId)
    : undefined
  if (
    participant &&
    (config.tools?.length ||
      config.allowedTools?.length ||
      config.canUseTool ||
      config.onPostToolUse ||
      config.dispatchContext ||
      config.isDispatchedSubagent ||
      config.permissionCeiling ||
      config.approvalRoute ||
      config.cwd ||
      options?.taskWorkspace?.enabled ||
      config.systemPrompt ||
      config.appendSystem ||
      config.outputFormat)
  ) {
    throw new Error(
      "Chat participant cannot satisfy the requested tools, workspace, prompt, or permission contract"
    )
  }
  const input = {
    ...(participant
      ? {
          chatParticipant: {
            pluginId: participant.pluginId,
            participantId: participant.participantId,
            generation: participant.generation,
          },
        }
      : {}),
    surface: options?.surface ?? "agent-executor",
    environment: {
      ...environment,
      prohibitCompletionFallback:
        environment.prohibitCompletionFallback ?? environment.isHeadlessHost,
    },
    flags,
    ...(options?.policy ? { policy: options.policy } : {}),
    identity: {
      ...(config.sessionId ? { sessionId: config.sessionId } : {}),
      ...config.executionIdentity,
      ...options?.identity,
    },
    legacy: {
      providerId: config.provider ?? config.defaultProvider,
      modelId: config.model,
      toolsEnabled: config.toolsEnabled,
      requireTools: options?.requireTools,
    },
  } satisfies Parameters<typeof resolveAgentExecutionSpec>[0]
  const preliminary = resolveAgentExecutionSpec(input)
  if (preliminary.spec.runtimePolicySource !== "auto") return preliminary

  const certification = await resolveActiveCertification({
    runtime: preliminary.spec.runtimeAdapter,
    ingressProtocol: config.provider ?? config.defaultProvider ?? "inherit",
    routeMode: preliminary.spec.route.kind,
    translationMode: "passthrough",
    deploymentRef:
      preliminary.spec.deploymentRef ?? config.provider ?? config.defaultProvider ?? "inherit",
    model: preliminary.spec.modelBindings.primary,
    requires: [...(options?.policy?.requires ?? [])],
    prefers: [...(options?.policy?.prefers ?? [])],
  })
  if (!certification?.accepted) {
    if (!certification?.blockedRequired?.length) return preliminary
    return {
      ...preliminary,
      missingRequired: [
        ...new Set([...preliminary.missingRequired, ...certification.blockedRequired]),
      ],
    }
  }
  return resolveAgentExecutionSpec({ ...input, certifiedPath: certification.certifiedPath })
}

/**
 * Resolve the authoritative execution spec for a config WITHOUT running a rail.
 *
 * Callers that need the frozen decision itself — the connector runtime reminting
 * a gateway ticket on a recovery turn, for instance — use this instead of
 * {@link executeAgentTurn}. It is the same resolution `executeAgentTurn`
 * performs, so the two can never disagree.
 */
export async function resolveAgentExecutionSpecForConfig(
  config: ExecuteAgentConfig,
  environment: AgentExecutionEnvironment,
  options?: AgentExecutionTurnOptions
) {
  const { getAgentExecutionFlags } = await import("./feature-flags")
  return resolveExecution(config, environment, options, getAgentExecutionFlags())
}

/**
 * One-shot agent turn through the unified authority. `environment` comes from
 * the caller (host truth: isTauri()/headless host status), never re-derived
 * here.
 */
export async function executeAgentTurn(
  prompt: string,
  config: ExecuteAgentConfig,
  environment: AgentExecutionEnvironment,
  options?: AgentExecutionTurnOptions
): Promise<AgentExecutionServiceResult> {
  // A run in a remote folder (ADR-0082 D1.2) has no local directory: a local
  // `cwd` or extra root would place, lease and track one on this desktop.
  if (config.remoteWorkspace && (config.cwd || config.additionalDirectories)) {
    const { cwd: _cwd, additionalDirectories: _roots, ...remote } = config
    config = remote
  }
  const { startToolExecutionRun, finishToolExecutionRun } =
    await import("@/lib/execution/acting-authority")
  const { personalEgressOptionsSource, bindPersonalEgressOptions } =
    await import("@/lib/execution/personal-egress")
  const producer = personalEgressOptionsSource(config)
  const { resolveRunAuthority, persistRunAuthority } = await import("@/lib/execution/run-authority")
  const suppliedRunId = options?.identity?.runId ?? config.executionIdentity?.runId
  const entry =
    config.parentRunId && !suppliedRunId
      ? await startToolExecutionRun(config.sessionId, {
          parentRunId: config.parentRunId,
          title: "Agent turn",
        })
      : undefined
  const runId = entry?.id ?? suppliedRunId
  let failed = true
  try {
    if (runId) {
      const inherited = await resolveRunAuthority({ runId, parentRunId: config.parentRunId })
      if (inherited.inheritedAuthority) {
        const effective = await persistRunAuthority(
          runId,
          inherited.authority ?? { schemaVersion: 1 }
        )
        if (effective.inheritedAuthority?.maxTurns !== undefined)
          config = {
            ...config,
            maxSteps: Math.min(config.maxSteps ?? Infinity, effective.inheritedAuthority.maxTurns),
          }
        if (effective.inheritedAuthority?.permissionMode) {
          const { deriveExternalSessionPermission } =
            await import("../external/policy/permission-cascade")
          const permissionMode =
            effective.inheritedAuthority.permissionMode === "auto"
              ? "acceptEdits"
              : effective.inheritedAuthority.permissionMode
          config = {
            ...config,
            permissionCeiling: deriveExternalSessionPermission(config.permissionCeiling ?? {}, {
              permissionMode,
            }),
          }
        }
        if (effective.inheritedAuthority?.tools) {
          const cap = effective.inheritedAuthority.tools
          config = {
            ...config,
            ...(cap.allow
              ? {
                  allowedTools:
                    config.allowedTools?.filter((tool) => cap.allow!.includes(tool)) ?? cap.allow,
                }
              : {}),
            ...(cap.deny
              ? { disallowedTools: [...new Set([...(config.disallowedTools ?? []), ...cap.deny])] }
              : {}),
          }
        }
      }
      config = {
        ...config,
        executionIdentity: {
          ...config.executionIdentity,
          runId,
          ...(entry?.sessionId ? { sessionId: entry.sessionId } : {}),
        },
      }
    }
    const result = await executeAgentTurnPrepared(
      prompt,
      producer ? bindPersonalEgressOptions(config, producer) : config,
      environment,
      entry ? { ...options, identity: { ...options?.identity, runId: entry.id } } : options
    )
    failed = false
    return result
  } finally {
    if (entry) await finishToolExecutionRun(entry.id, failed)
  }
}

async function executeAgentTurnPrepared(
  prompt: string,
  config: ExecuteAgentConfig,
  environment: AgentExecutionEnvironment,
  options?: AgentExecutionTurnOptions
): Promise<AgentExecutionServiceResult> {
  const [{ getAgentExecutionFlags }, executor] = await Promise.all([
    import("./feature-flags"),
    import("@/lib/ai/agent/agent-executor"),
  ])

  const { personalEgressOptionsSource, bindPersonalEgressOptions } =
    await import("@/lib/execution/personal-egress")
  const completionProducer = personalEgressOptionsSource(config)

  if (options?.identity?.runId)
    config = {
      ...config,
      executionIdentity: {
        runId: options.identity.runId,
        ...(options.identity.sessionId ? { sessionId: options.identity.sessionId } : {}),
        ...(options.identity.attemptId ? { attemptId: options.identity.attemptId } : {}),
      },
    }
  const surface = options?.surface ?? "agent-executor"
  const remoteWorkspace =
    config.isDispatchedSubagent && config.approvalRoute
      ? (await import("@/lib/task-workspace/remote-workflow")).remoteWorkflowSession(
          config.approvalRoute.parentSessionId
        )
      : undefined
  if (remoteWorkspace) {
    const read = "mcp__cognia-plugin-tools__wf_read_graph"
    if (
      !config.executionIdentity?.runId ||
      config.sessionId ||
      config.remoteWorkspace ||
      config.additionalDirectories?.length ||
      !config.allowedTools?.includes(read)
    )
      throw new Error("Remote workflow dispatch requires a session-bound graph reader")
    // This lease provides graph access only. A local checkout or default
    // completion fallback would silently switch the resource being read.
    config = {
      ...config,
      cwd: undefined,
      allowedTools: [read],
      mcpServerIds: [],
      dispatchContext: undefined,
    }
    options = {
      ...options,
      policy: {
        executionKind: "agent",
        runtimePolicy: "ai-sdk",
        ...options?.policy,
        fallbackPolicy: "none",
      },
    }
  }
  const resolution = await resolveExecution(config, environment, options, getAgentExecutionFlags())
  const { spec } = resolution

  // Fail-before-spend: hard capabilities the frozen runtime cannot serve
  // reject BEFORE any provider call — a completion is never consumed instead.
  if (resolution.missingRequired.length > 0) {
    throw new AgentCapabilityUnsatisfiedError(resolution.missingRequired)
  }

  void trackEvent("agent.execution.resolved", {
    surface,
    runtime: spec.runtimeAdapter,
    routeKind: spec.route.kind,
    executionKind: spec.executionKind,
    legacyMigrated: spec.legacyMigrated === true,
  }).catch(() => {})

  const stamp = (result: ExecuteAgentResult): AgentExecutionServiceResult => ({
    ...result,
    runtime: spec.runtimeAdapter,
    routeKind: spec.route.kind,
    executionFingerprint: spec.executionFingerprint,
    ...(spec.legacyMigrated ? { legacyMigrated: true } : {}),
  })

  const hostAvailable = agentHostAvailable(environment)

  const executeResolved = async (
    effectiveConfig: ExecuteAgentConfig
  ): Promise<AgentExecutionServiceResult> => {
    if (completionProducer) bindPersonalEgressOptions(effectiveConfig, completionProducer)
    if (spec.chatParticipant) {
      const { runVscodeChatAgentTurn } = await import("@/lib/plugin/vscode-shim/chat-turn")
      return stamp(await runVscodeChatAgentTurn(prompt, effectiveConfig, spec.chatParticipant))
    }
    // Intentional completion (toolsEnabled false/absent, or explicit policy).
    if (spec.executionKind === "completion") {
      return stamp(await executor.runCompletionRail(prompt, effectiveConfig))
    }

    // Agent rail: requires a host. Host availability is resolver-environment
    // truth (desktop sidecar / headless host / paired host), NEVER re-probed
    // ad hoc here.
    if (hostAvailable) {
      return stamp(await executor.runAgentRail(prompt, effectiveConfig))
    }

    // No host: only an EXPLICIT completion fallback may degrade — and the
    // result says so. Everything else fails closed.
    if (spec.fallbackPolicy === "completion") {
      const result = stamp(await executor.runCompletionRail(prompt, effectiveConfig))
      return {
        ...result,
        degradedReason: spec.legacyMigrated ? "legacy-completion-fallback" : "sidecar-unavailable",
      }
    }
    throw new AgentHostUnavailableError(spec.hostRef)
  }

  if (remoteWorkspace) {
    if (!hostAvailable || spec.executionKind !== "agent" || spec.runtimeAdapter !== "ai-sdk")
      throw new Error("Remote workflow dispatch requires a tool-enabled Host")
    await remoteWorkspace.check()
    return executeResolved(config)
  }
  const tracking =
    options?.taskWorkspace ??
    (config.cwd ? { enabled: true, agentId: spec.identity.runId, agentKind: surface } : undefined)
  if (tracking?.enabled && config.cwd && spec.executionKind === "agent" && hostAvailable) {
    const [
      { acquireWorkspaceBundle },
      { openWorkspaceBundleTurnLease },
      { bundleRootsForPath, RUN_PRIMARY_ROOT_ID },
    ] = await Promise.all([
      import("@/lib/task-workspace/client"),
      import("@/lib/task-workspace/run-lease"),
      import("@/lib/task-workspace/workspace-provisioning"),
    ])
    const primaryLogicalRootId = RUN_PRIMARY_ROOT_ID
    const base =
      surface === "chat"
        ? ({ kind: "workingState" } as const)
        : ({ kind: "remoteDefault" } as const)
    // The run's directory, plus every other repository of the workspace that
    // mounts it, each provisioned from its own declaration.
    const cwd = config.cwd
    const { roots, ...provisioning } = await bundleRootsForPath(cwd).catch(() => ({
      roots: [{ logicalRootId: primaryLogicalRootId, role: "primary" as const, sourceRoot: cwd }],
    }))
    // The turn's abort cancels its checkout, which the host keys by owner. A
    // turn with no session of its own shares the "session-unbound" owner with
    // every other such turn, so its abort would reach their checkouts too; it
    // stays bounded by the host's acquisition deadline instead.
    const acquireOptions: [] | [{ signal: AbortSignal }] =
      config.abortSignal && config.sessionId ? [{ signal: config.abortSignal }] : []
    const bundle = await acquireWorkspaceBundle(
      {
        ownerType: "session",
        ownerRef: spec.identity.sessionId,
        environmentKind: "managed",
        base,
        roots,
        ...provisioning,
      },
      ...acquireOptions
    )
    const lease = await openWorkspaceBundleTurnLease(bundle, primaryLogicalRootId, {
      executorStopRequired: true,
      taskId: tracking.taskId ?? `agent:${spec.identity.sessionId}`,
      sessionId: spec.identity.sessionId,
      runId: spec.identity.runId,
      ...(tracking.parentRunId ? { parentRunId: tracking.parentRunId } : {}),
      agentId: tracking.agentId,
      agentKind: tracking.agentKind,
      workspaceRoot: config.cwd,
      base,
      executionRunId: tracking.executionRunId ?? spec.identity.runId,
      traceId: resolution.trace.traceId,
      ...(tracking.traceSpanId ? { traceSpanId: tracking.traceSpanId } : {}),
      ...(spec.identity.turnId ? { turnId: spec.identity.turnId } : {}),
      attemptId: spec.identity.attemptId,
      ...(spec.identity.providerAttemptId
        ? { providerAttemptId: spec.identity.providerAttemptId }
        : {}),
      surface,
      ...(tracking.trackingPolicy ? { trackingPolicy: tracking.trackingPolicy } : {}),
    })
    if (!lease) {
      throw new Error("Registry did not return an Agent Bundle Turn execution root")
    }
    const executorStops: Promise<void>[] = []
    const stopEvidence = () =>
      executorStops.length ? Promise.all(executorStops).then(() => undefined) : undefined
    try {
      const value = await executeResolved({
        ...config,
        onExecutorStarted: (stopped) => {
          executorStops.push(stopped)
          void stopped.catch(() => undefined)
          config.onExecutorStarted?.(stopped)
        },
        cwd: lease.primaryAlias,
        ...(lease.additionalAliases.length > 0
          ? { additionalDirectories: [...lease.additionalAliases] }
          : {}),
      })
      const stopped = stopEvidence()
      await (stopped ? lease.settle("ready", stopped) : lease.settle("ready"))
      return { ...value, taskWorkspaceRunId: lease.run.runId }
    } catch (error) {
      const stopped = stopEvidence()
      await (stopped ? lease.abort(stopped) : lease.abort()).catch(() => undefined)
      throw error
    }
  }

  const result = await executeResolved(config)
  if (tracking?.enabled && (!config.cwd || !hostAvailable)) {
    return { ...result, trackingUnavailable: true }
  }
  return result
}

/**
 * Open a streaming / multi-turn handle bound to ONE frozen execution spec for
 * the session (ADR-0090). The handle's capability gates and frozen
 * model bindings all come from this single resolution — callers must never
 * re-derive runtime/route/host once the handle exists. Hard-required
 * capabilities fail closed BEFORE the handle is created.
 *
 * No longer dormant: `createAgentExecutionHandle` has real production callers
 * in Chat (`hooks/chat/agent-chat-send.ts`) and the TUI
 * (`cli/src/tui/hooks/useAgentSession.tsx`). The old "INTENTIONALLY DORMANT
 * until Phase 7" label outlived its truth by two commits; the guard test that
 * was supposed to catch that is rewritten alongside this.
 */
export async function openAgentSession(input: {
  sessionId: string
  environment: AgentExecutionEnvironment
  legacy?: { providerId?: string; modelId?: string; toolsEnabled?: boolean }
  options?: AgentExecutionTurnOptions
}): Promise<{
  handle: import("./agent-execution-handle").AgentExecutionHandle
  spec: import("@cognia/agent-config-types/agent-execution").ResolvedAgentExecutionSpec
}> {
  const [{ getAgentExecutionFlags }, { createAgentExecutionHandle }] = await Promise.all([
    import("./feature-flags"),
    import("./agent-execution-handle"),
  ])
  const resolution = await resolveExecution(
    {
      sessionId: input.sessionId,
      provider: input.legacy?.providerId,
      model: input.legacy?.modelId,
      toolsEnabled: input.legacy?.toolsEnabled,
    },
    input.environment,
    input.options,
    getAgentExecutionFlags()
  )
  if (resolution.missingRequired.length > 0) {
    throw new AgentCapabilityUnsatisfiedError(resolution.missingRequired)
  }
  return {
    handle: createAgentExecutionHandle(input.sessionId, resolution.spec),
    spec: resolution.spec,
  }
}

/**
 * Convenience wrapper over {@link executeAgentTurn} for callers that run in
 * whatever shell this process is. The environment is derived from the host
 * profile (`resolveAgentExecutionEnvironment`), so the headless Node backend, the
 * desktop, and a paired companion each resolve to their real host instead of
 * every non-Tauri process being treated as a host-less web renderer.
 *
 * Deliberately does NOT delegate to `executeAgent`: that function now delegates
 * *here*, so a fallback in this direction would be an infinite loop.
 */
export async function executeAgentTurnFromRenderer(
  prompt: string,
  config: ExecuteAgentConfig,
  options?: AgentExecutionTurnOptions
): Promise<AgentExecutionServiceResult> {
  const { resolveAgentExecutionEnvironment } = await import("./host-environment")
  return executeAgentTurn(prompt, config, resolveAgentExecutionEnvironment(), options)
}
