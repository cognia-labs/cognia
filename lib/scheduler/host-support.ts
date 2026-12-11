/**
 * Host support matrix for scheduled-task types (spec
 * `docs/superpowers/specs/2026-08-16-scheduler-host-neutral-design.md`).
 *
 * The scheduler runs on four host shapes — the Tauri desktop, the headless
 * brain (`cognia-agent serve`), the Capacitor mobile shell and a plain
 * browser. Executors used to branch on `isTauri()` ad hoc, which silently
 * failed every chat/agent/script/backup task on the headless brain even though
 * the scheduler runtime is registered there. This module is the SINGLE source
 * of truth for "can task type X run on host H":
 *
 *   - executors call {@link assertTaskTypeSupportedOnHost} /
 *     {@link unsupportedOnHost} to fail with a structured reason instead of a
 *     free-form string;
 *   - the task form disables (never hides) types that cannot run on the host
 *     whose schedule is being edited (local or remote), with the same reason;
 *   - the docs "runnable-by-host matrix" is derived from
 *     {@link TASK_TYPE_HOST_REQUIREMENTS}.
 *
 * Requirements are expressed as platform capability ids
 * (`lib/platform/capabilities.ts`) plus two host-shape requirements the
 * capability vocabulary does not carry:
 *
 *   - `host-filesystem` — the executor reads/writes the host's own filesystem
 *     (backups). True on the desktop and the headless brain;
 *     false in a browser or the mobile webview.
 *   - `desktop-shell`   — the executor needs the Tauri desktop process itself
 *     (OS scheduler, tray, native windows). Never satisfied off-desktop.
 *
 * Pure leaf: no React, no `@/lib/tauri`. Safe to import from executors, the
 * store, UI, and docs generators.
 */

import {
  detectLocalCapabilities,
  hasCapability,
  type CapabilityId,
} from "@/lib/platform/capabilities"
import { detectPlatform, type Platform } from "@/lib/platform/detect"
import type { ScheduledTaskType, TaskExecutionTerminalReason } from "@/types/scheduler"

/** A capability id or one of the two host-shape requirements. */
export type SchedulerHostRequirement = CapabilityId | "host-filesystem" | "desktop-shell"

/** What the caller knows about the host whose schedule is being evaluated. */
export interface SchedulerHostDescriptor {
  platform: Platform
  capabilities: readonly CapabilityId[]
}

/**
 * Task types that still exist in the persisted enum but have no executor and
 * must not be created anymore. Existing rows are auto-paused at scheduler
 * init (see `TaskSchedulerImpl.pauseDeprecatedTasks`) and labelled in the UI.
 *
 * - `sync`          — never had a backing system in cognia-next; the mobile
 *                     sync orchestrator is event-driven, not scheduler-driven.
 * - `ai-generation` — fully overlapped by `chat` (a prompt + resolved options).
 */
export const DEPRECATED_TASK_TYPES: readonly ScheduledTaskType[] = Object.freeze([
  "sync",
  "ai-generation",
] as const)

/**
 * Task types that are created by their owning subsystem's settings card (or
 * programmatically) rather than from the generic task form. They stay
 * visible/pausable in the list but are not offered in the type picker.
 */
export const CARD_AUTHORED_TASK_TYPES: readonly ScheduledTaskType[] = Object.freeze([
  "twin",
  "radar-report",
  // Authored by the /issues project console when a GitHub repo resource is
  // bound (`lib/issues/github-sync-schedule.ts`), never from the task form.
  "github-issue-sync",
  "external-sync-renewal",
  // Authored from the issue detail panel and the `issue.wakeup_*` skills
  // (`lib/issues/wakeups/service.ts`): the payload names an issue and a match
  // the generic form has no fields for.
  "issue-wakeup",
  "provider-diagnostics-refresh",
  // Installed at scheduler init (`lib/chat/auto-archive-schedule.ts`) and
  // driven by the Settings → Conversation control, never from the task form.
  "conversation-auto-archive",
  // Installed at scheduler init (`lib/files-library/trash-purge-schedule.ts`);
  // its only input is the Files Trash, never a form.
  "files-trash-purge",
  // Installed at scheduler init (`lib/harness/runtime/background.ts`); it
  // drains runs queued from failed turns, never a form.
  "harness-evolution-sweep",
  "connection:scheduled:digest",
  "connection:outbound:send",
  "connection:housekeeping:clock",
  "connection:housekeeping:outbound-retention",
  "connection:housekeeping:connector-retention",
  "connection:housekeeping:callback-bindings",
  "connection:housekeeping:execution-runs",
  // The daily housekeeping clock fans out to this one too
  // (`lib/connectors/housekeeping-scheduler.ts`).
  "connection:housekeeping:attachment-cache",
  "connection:presence:refresh",
  // Authored by an installation's armed timed triggers
  // (`lib/bot/schedule/reconcile-timed-triggers.ts`), never from the task form:
  // its payload names an installation and a trigger id, and a hand-typed one
  // would fire against a Bot that does not exist.
  "bot",
] as const)

/** True when the type is authored by its own card / subsystem, not the form. */
export function isCardAuthoredTaskType(type: string): type is ScheduledTaskType {
  return (CARD_AUTHORED_TASK_TYPES as readonly string[]).includes(type)
}

/**
 * Per-type host requirements. A type absent from this table has no
 * requirement beyond "an executor is registered" (plugin/custom/im-push/…).
 *
 * Keep this in sync with what each executor actually touches:
 *   sidecar          → drives a Claude turn (`agent_send`) or an ACP agent
 *   shell            → spawns processes through the jobs supervisor / shell
 *   host-filesystem  → writes backups
 */
export const TASK_TYPE_HOST_REQUIREMENTS: Readonly<
  Partial<Record<ScheduledTaskType, readonly SchedulerHostRequirement[]>>
> = Object.freeze({
  chat: ["sidecar"],
  agent: ["sidecar"],
  skill: ["sidecar"],
  goal: ["sidecar"],
  plan: ["sidecar"],
  "agent-team": ["sidecar"],
  "external-agent": ["shell"],
  script: ["shell"],
  "background-command": ["shell"],
  monitor: ["shell"],
  backup: ["host-filesystem"],
  workflow: [],
  "im-push": ["connector-runtime"],
  test: [],
} as const)

export type TaskTypeHostSupportReason =
  "deprecated-type" | "missing-capability" | "missing-host-filesystem" | "desktop-only"

export interface TaskTypeHostSupport {
  supported: boolean
  reason?: TaskTypeHostSupportReason
  /** Requirements the host does not satisfy (empty when supported). */
  missing: readonly SchedulerHostRequirement[]
  /** Every requirement the type declares (for the docs matrix / tooltips). */
  requires: readonly SchedulerHostRequirement[]
}

const HOST_FILESYSTEM_PLATFORMS: ReadonlySet<Platform> = new Set(["tauri", "headless"])

/** Describe the local runtime (platform + capability baseline). */
export function describeLocalSchedulerHost(): SchedulerHostDescriptor {
  return { platform: detectPlatform(), capabilities: detectLocalCapabilities() }
}

/** True when the host can satisfy one requirement. */
export function hostSatisfies(
  requirement: SchedulerHostRequirement,
  host: SchedulerHostDescriptor
): boolean {
  if (requirement === "host-filesystem") return HOST_FILESYSTEM_PLATFORMS.has(host.platform)
  if (requirement === "desktop-shell") return host.platform === "tauri"
  return hasCapability(requirement, host.capabilities)
}

/** True when the type is deprecated (no executor, auto-paused, not creatable). */
export function isDeprecatedTaskType(type: string): type is ScheduledTaskType {
  return (DEPRECATED_TASK_TYPES as readonly string[]).includes(type)
}

/**
 * Evaluate whether `type` can run on `host`. Deprecation wins over every other
 * reason; otherwise the first unmet requirement decides the reason and every
 * unmet requirement is reported in `missing`.
 */
export function getTaskTypeHostSupport(
  type: ScheduledTaskType,
  host: SchedulerHostDescriptor = describeLocalSchedulerHost()
): TaskTypeHostSupport {
  const requires = TASK_TYPE_HOST_REQUIREMENTS[type] ?? []
  if (isDeprecatedTaskType(type)) {
    return { supported: false, reason: "deprecated-type", missing: [], requires }
  }
  const missing = requires.filter((requirement) => !hostSatisfies(requirement, host))
  if (missing.length === 0) return { supported: true, missing, requires }
  const first = missing[0]
  const reason: TaskTypeHostSupportReason =
    first === "host-filesystem"
      ? "missing-host-filesystem"
      : first === "desktop-shell"
        ? "desktop-only"
        : "missing-capability"
  return { supported: false, reason, missing, requires }
}

/** Human-readable (log / execution row) explanation; UI uses i18n keys instead. */
export function describeUnsupportedTaskType(
  type: ScheduledTaskType,
  support: TaskTypeHostSupport,
  host: SchedulerHostDescriptor = describeLocalSchedulerHost()
): string {
  switch (support.reason) {
    case "deprecated-type":
      return `Task type "${type}" is deprecated and has no executor; recreate it as a "chat" task or delete it.`
    case "missing-host-filesystem":
      return `Task type "${type}" needs the host filesystem, which the ${host.platform} host does not expose (run it on the desktop app or a cloud host).`
    case "desktop-only":
      return `Task type "${type}" requires the Cognia desktop app.`
    case "missing-capability":
      return `Task type "${type}" requires the ${support.missing.join(", ")} capability, which the ${host.platform} host does not provide.`
    default:
      return `Task type "${type}" is supported on this host.`
  }
}

/** Terminal reason recorded on an execution that was refused by the host gate. */
export const UNSUPPORTED_ON_HOST_TERMINAL_REASON: TaskExecutionTerminalReason =
  "unsupported-on-host"

/**
 * Structured executor result for a host-gate refusal. Executors return this
 * verbatim so the scheduler stamps `terminalReason: "unsupported-on-host"`
 * and the UI can explain the failure without parsing the error string.
 */
export function unsupportedOnHost(
  type: ScheduledTaskType,
  support: TaskTypeHostSupport,
  host: SchedulerHostDescriptor = describeLocalSchedulerHost()
): {
  success: false
  error: string
  terminalReason: TaskExecutionTerminalReason
  output: {
    hostSupport: {
      reason?: TaskTypeHostSupportReason
      missing: SchedulerHostRequirement[]
      platform: Platform
    }
  }
} {
  return {
    success: false,
    error: describeUnsupportedTaskType(type, support, host),
    terminalReason: UNSUPPORTED_ON_HOST_TERMINAL_REASON,
    output: {
      hostSupport: {
        reason: support.reason,
        missing: [...support.missing],
        platform: host.platform,
      },
    },
  }
}

/**
 * Convenience for executors: returns `null` when the type may run here, else
 * the structured refusal result. Executors call this first, before any I/O.
 */
export function assertTaskTypeSupportedOnHost(
  type: ScheduledTaskType,
  host: SchedulerHostDescriptor = describeLocalSchedulerHost()
): ReturnType<typeof unsupportedOnHost> | null {
  const support = getTaskTypeHostSupport(type, host)
  return support.supported ? null : unsupportedOnHost(type, support, host)
}

/**
 * Structured diagnostic codes for per-agent, per-host, per-workspace readiness
 * before submitting or running a scheduled external-agent task (F4).
 *
 * Kept explicitly separate from global Host `/readyz`: the Host control plane
 * can be healthy (`hostReady: true`) while one specific external agent lacks a
 * binary, consent, login/credentials, container image, or reachable workspace.
 */
export type ScheduledExternalAgentDiagnosticCode =
  | "missing-host-capability"
  | "agent-not-configured"
  | "agent-disabled"
  | "missing-binary"
  | "version-consent-required"
  | "missing-credentials"
  | "agent-blocked"
  | "workspace-unreachable"
  | "missing-image"
  | "placement-refused"

export interface ScheduledExternalAgentCheck {
  dimension: "host" | "agent" | "workspace" | "placement"
  status: "ready" | "degraded" | "blocked"
  code?: ScheduledExternalAgentDiagnosticCode
  reason?: string
}

export interface ScheduledExternalAgentReadiness {
  ready: boolean
  /** Distinguishes healthy Host vs single-agent degradation vs hard Host block. */
  status: "ready" | "degraded" | "blocked"
  hostReady: boolean
  agentId: string
  checks: ScheduledExternalAgentCheck[]
}

export interface ScheduledExternalAgentReadinessInput {
  agentId: string
  projectId?: string
  cwd?: string
}

export interface ScheduledExternalAgentReadinessDeps {
  host?: SchedulerHostDescriptor
  loadAgentConfig?: (agentId: string) => Promise<{
    enabled: boolean
    config: Record<string, unknown>
  } | null>
  assessAgentReadiness?: (config: Record<string, unknown>) => Promise<{
    status: "ready" | "needs-runtime" | "needs-consent" | "needs-credentials" | "blocked"
    reasonCode?: string
    reason?: string
  }>
  resolveWorkspaceCwd?: (input: { projectId?: string; cwd?: string }) => Promise<string | undefined>
  checkPlacement?: (input: {
    agentId: string
    projectId?: string
    cwd?: string
  }) => Promise<
    { ok: true } | { ok: false; code?: "missing-image" | "placement-refused"; reason: string }
  >
}

function mapLifecycleStatusToCode(
  status: "needs-runtime" | "needs-consent" | "needs-credentials" | "blocked"
): ScheduledExternalAgentDiagnosticCode {
  switch (status) {
    case "needs-runtime":
      return "missing-binary"
    case "needs-consent":
      return "version-consent-required"
    case "needs-credentials":
      return "missing-credentials"
    case "blocked":
    default:
      return "agent-blocked"
  }
}

/**
 * Assess whether a scheduled `external-agent` task can actually execute for
 * `(agentId, host, workspace)` BEFORE task submission or dispatch (F4).
 *
 * Uses lazy imports for default Host readers so `host-support.ts` remains a
 * pure leaf safe to import from UI, executors, and docs generators.
 */
export async function assessScheduledExternalAgentReadiness(
  input: ScheduledExternalAgentReadinessInput,
  deps: ScheduledExternalAgentReadinessDeps = {}
): Promise<ScheduledExternalAgentReadiness> {
  const host = deps.host ?? describeLocalSchedulerHost()
  const checks: ScheduledExternalAgentCheck[] = []

  const hostSupport = getTaskTypeHostSupport("external-agent", host)
  if (!hostSupport.supported) {
    checks.push({
      dimension: "host",
      status: "blocked",
      code: "missing-host-capability",
      reason: describeUnsupportedTaskType("external-agent", hostSupport, host),
    })
    return {
      ready: false,
      status: "blocked",
      hostReady: false,
      agentId: input.agentId,
      checks,
    }
  }
  checks.push({ dimension: "host", status: "ready" })

  const loadConfig =
    deps.loadAgentConfig ??
    (async (agentId: string) => {
      const { getExternalAgentConfig } = await import("@/lib/db/external-agent-configs")
      const record = await getExternalAgentConfig(agentId).catch(() => null)
      if (record) {
        return {
          enabled: record.enabled,
          config: record.config as unknown as Record<string, unknown>,
        }
      }
      const { getExternalAgentManager } = await import("@/lib/ai/agent/external/manager")
      const runtime = getExternalAgentManager().getAgent(agentId)
      if (!runtime) return null
      return {
        enabled: runtime.config.enabled !== false,
        config: runtime.config as unknown as Record<string, unknown>,
      }
    })

  const loaded = await loadConfig(input.agentId)
  if (!loaded) {
    checks.push({
      dimension: "agent",
      status: "degraded",
      code: "agent-not-configured",
      reason: `External agent "${input.agentId}" is not configured on this host.`,
    })
  } else if (!loaded.enabled) {
    checks.push({
      dimension: "agent",
      status: "degraded",
      code: "agent-disabled",
      reason: `External agent "${input.agentId}" is disabled on this host.`,
    })
  } else {
    const assess =
      deps.assessAgentReadiness ??
      (async (config: Record<string, unknown>) => {
        const { defaultReadinessAssessor } =
          await import("@/lib/ai/agent/external/config/host-config-service")
        const assessor = await defaultReadinessAssessor()
        return assessor(config as never)
      })
    try {
      const verdict = await assess(loaded.config)
      if (verdict.status === "ready") {
        checks.push({ dimension: "agent", status: "ready" })
      } else {
        checks.push({
          dimension: "agent",
          status: verdict.status === "blocked" ? "blocked" : "degraded",
          code: mapLifecycleStatusToCode(verdict.status),
          reason:
            verdict.reason ?? `External agent "${input.agentId}" is not ready (${verdict.status}).`,
        })
      }
    } catch (error) {
      checks.push({
        dimension: "agent",
        status: "blocked",
        code: "agent-blocked",
        reason: error instanceof Error ? error.message : String(error),
      })
    }
  }

  let resolvedCwd = input.cwd
  if (input.projectId || input.cwd) {
    const resolveCwd =
      deps.resolveWorkspaceCwd ??
      (async ({ projectId, cwd }: { projectId?: string; cwd?: string }) => {
        if (host.platform === "headless" && projectId) {
          const [{ getDb }, { hostWorkingDirectory }] = await Promise.all([
            import("@/lib/db/schema"),
            import("@/lib/remote-host/code-supply/host-project-source"),
          ])
          const project = await getDb().projects.get(projectId)
          return hostWorkingDirectory({ cwd, project })
        }
        return cwd
      })
    try {
      resolvedCwd = await resolveCwd({ projectId: input.projectId, cwd: input.cwd })
      checks.push({ dimension: "workspace", status: "ready" })
    } catch (error) {
      checks.push({
        dimension: "workspace",
        status: "degraded",
        code: "workspace-unreachable",
        reason: error instanceof Error ? error.message : String(error),
      })
    }
  }

  const agentReady = checks.some((check) => check.dimension === "agent" && check.status === "ready")
  const checkPlacement =
    deps.checkPlacement ??
    (host.platform === "headless" && agentReady && Boolean(input.projectId || resolvedCwd)
      ? async ({
          agentId,
          projectId,
          cwd,
        }: {
          agentId: string
          projectId?: string
          cwd?: string
        }): Promise<
          { ok: true } | { ok: false; code?: "missing-image" | "placement-refused"; reason: string }
        > => {
          const [{ ensureHostAgentPlacement }, { getExternalAgentManager }] = await Promise.all([
            import("@/lib/sandbox/host-agent-placement"),
            import("@/lib/ai/agent/external/manager"),
          ])
          const result = await ensureHostAgentPlacement(
            {
              agentId,
              ...(projectId ? { projectId } : {}),
              ...(cwd ? { cwd, projectPath: cwd } : {}),
            },
            getExternalAgentManager()
          )
          if (
            result &&
            typeof result === "object" &&
            "kind" in result &&
            result.kind === "refused"
          ) {
            const reason =
              "reason" in result && typeof result.reason === "string"
                ? result.reason
                : "Host placement refused"
            return {
              ok: false,
              code: /image|bundle/i.test(reason) ? "missing-image" : "placement-refused",
              reason,
            }
          }
          return { ok: true }
        }
      : undefined)

  if (checkPlacement) {
    try {
      const placement = await checkPlacement({
        agentId: input.agentId,
        projectId: input.projectId,
        cwd: resolvedCwd,
      })
      if (placement.ok) {
        checks.push({ dimension: "placement", status: "ready" })
      } else {
        checks.push({
          dimension: "placement",
          status: "degraded",
          code: placement.code ?? "placement-refused",
          reason: placement.reason,
        })
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const isMissingImage = /image|bundle/i.test(message)
      checks.push({
        dimension: "placement",
        status: "degraded",
        code: isMissingImage ? "missing-image" : "placement-refused",
        reason: message,
      })
    }
  }

  const hasBlocked = checks.some((check) => check.status === "blocked")
  const hasDegraded = checks.some((check) => check.status === "degraded")
  const status: ScheduledExternalAgentReadiness["status"] = hasBlocked
    ? "blocked"
    : hasDegraded
      ? "degraded"
      : "ready"

  return {
    ready: status === "ready",
    status,
    hostReady: true,
    agentId: input.agentId,
    checks,
  }
}
