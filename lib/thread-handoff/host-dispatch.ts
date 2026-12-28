/**
 * Host-side RPC dispatcher and environment inspection for thread handoff commands.
 *
 * Validates inbound commands, recomputes local preflight capabilities and workspace
 * bindings on the receiving host, and delegates state transitions to the handoff service.
 */

import type { CanonicalSession } from "@cognia/agent-config-types/canonical-session"
import type { ThreadHandoffTicket } from "@cognia/agent-config-types/thread-handoff"
import type { CredentialReference } from "@cognia/provider-types/provider-profile"

import { getThreadHandoffTicket } from "@/lib/db/thread-handoff-tickets"
import { recordHostDispatchCorrection } from "@/lib/placement/dispatch-failure-audit"
import { getAllProjects } from "@/lib/db/projects"
import { resolveCharacterById } from "@/lib/db/characters"
import { resolvePortableExternalRuntimeFamily } from "@/lib/chat/import-handoff-session"
import { allRootPaths, primaryRootOf } from "@/lib/workspace/roots"
import { listDeploymentProfiles, listProviderProfiles } from "@/lib/db/provider-profiles"
import { verifiedThreadHandoffAttachmentRefs } from "./attachments"
import { detectLocalCapabilities } from "@/lib/platform/capabilities"
import { detectPlatform } from "@/lib/platform/detect"
import { buildLocalHostFeatureManifest } from "@/lib/platform/host-feature-manifest"

import {
  abortThreadHandoff,
  acceptThreadHandoff,
  commitThreadHandoff,
  offerThreadHandoff,
  preflightThreadHandoff,
  type AcceptedThreadHandoffProof,
  type SourceCommitProof,
  type ThreadHandoffPreflightEnvironment,
  type ThreadHandoffWorkspaceBinding,
} from "./service"
import type { CodeCheckout } from "@/lib/task-workspace/types"
import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"

/** Supported RPC command names for the thread handoff protocol. */
export const THREAD_HANDOFF_COMMANDS = [
  "thread_handoff_offer",
  "thread_handoff_preflight",
  "thread_handoff_accept",
  "thread_handoff_commit",
  "thread_handoff_abort",
  "thread_handoff_status",
] as const

/** Union of supported thread handoff RPC command names. */
export type ThreadHandoffCommand = (typeof THREAD_HANDOFF_COMMANDS)[number]

/** Type guard checking whether a string is a supported thread handoff RPC command. */
export function isThreadHandoffCommand(value: string): value is ThreadHandoffCommand {
  return (THREAD_HANDOFF_COMMANDS as readonly string[]).includes(value)
}

export function credentialRefId(ref: CredentialReference): string {
  switch (ref.kind) {
    case "legacy-provider-settings":
      return `legacy-provider-settings:${ref.providerId}`
    case "subscription-vault":
      return `subscription-vault:${ref.providerId}`
    case "secret-store":
      return `secret-store:${ref.secretId}`
    case "env":
      return `env:${ref.var}`
  }
}

/** Inspect this host's local providers, runtimes, workspaces, and verified attachments for handoff preflight. */
export async function buildThreadHandoffPreflightEnvironment(
  ticket: ThreadHandoffTicket
): Promise<ThreadHandoffPreflightEnvironment> {
  const platform = detectPlatform()
  const [providers, deployments, projects] = await Promise.all([
    listProviderProfiles(),
    listDeploymentProfiles(),
    getAllProjects(),
  ])
  const manifest = buildLocalHostFeatureManifest({ platform })
  const attachmentRefs = await verifiedThreadHandoffAttachmentRefs(ticket)

  // One detection, three reads: three calls could disagree if detection ever
  // stops being pure, and a preflight that reports capabilities inconsistent
  // with its own `nativeRuntimeAvailable` is worse than a slow one.
  const capabilities = [...detectLocalCapabilities(), "thread-handoff-structured-v1"]
  if (platform === "tauri" || platform === "headless") capabilities.push("ai-sdk-minimal-v1")
  const availableRuntimes: NonNullable<ThreadHandoffPreflightEnvironment["availableRuntimes"]> =
    platform === "mobile"
      ? [{ kind: "builtin", family: "ai-sdk" }]
      : [
          { kind: "builtin", family: "ai-sdk" },
          { kind: "builtin", family: "claude-agent-sdk" },
        ]
  if (platform !== "mobile") {
    try {
      const { useExternalAgentStore } = await import("@/stores/agent/external-agent-store")
      for (const config of Object.values(useExternalAgentStore.getState().agents ?? {})) {
        if (config.enabled === false) continue
        const family = resolvePortableExternalRuntimeFamily(config)
        if (family) availableRuntimes.push({ kind: "external", family, agentId: config.id })
      }
    } catch {
      // External agent store unavailable in headless/minimal environments.
    }
  }
  const characterIds: string[] = []
  if (ticket.continuation.characterId) {
    try {
      if (await resolveCharacterById(ticket.continuation.characterId)) {
        characterIds.push(ticket.continuation.characterId)
      }
    } catch {
      // Missing/unreadable character store leaves characterIds empty so preflight discloses loss.
    }
  }

  return {
    capabilities,
    hostOperations: manifest.operations
      .filter((operation) => operation.healthy)
      .map((operation) => ({ feature: operation.feature, operation: operation.name })),
    providerRefs: [
      ...providers.map((profile) => profile.id),
      ...deployments.flatMap((deployment) =>
        [deployment.id, deployment.providerRef, deployment.legacyProviderId].filter(
          (value): value is string => typeof value === "string"
        )
      ),
    ],
    models: deployments.flatMap((deployment) =>
      deployment.models.flatMap((model) =>
        [model.id, model.upstreamId, model.canonicalModelRef].filter(
          (value): value is string => typeof value === "string"
        )
      )
    ),
    credentialProfileRefs: deployments.flatMap((deployment) =>
      deployment.credentialProfileRef ? [credentialRefId(deployment.credentialProfileRef)] : []
    ),
    workspaceRefs: projects.flatMap((project) => [project.id, ...allRootPaths(project)]),
    attachmentRefs,
    protocolVersion: manifest.protocol.max,
    // Shell availability does not establish that this host holds the source native session.
    nativeRuntimeAvailable: false,
    availableRuntimes,
    characterIds,
  }
}

/** What binding a continued session needs from this host. */
export interface ThreadHandoffBindingSources {
  project(projectId: string): Promise<Pick<Project, "id" | "roots"> | undefined>
  checkout(checkoutId: string): Promise<CodeCheckout | null>
}

/**
 * Resolve the local workspace and code checkout where a continued session should be
 * bound. Throws if the ticket references a checkout that does not exist on this host.
 */
export async function resolveThreadHandoffWorkspaceBinding(
  ticket: ThreadHandoffTicket,
  sources: ThreadHandoffBindingSources = defaultThreadHandoffBindingSources()
): Promise<ThreadHandoffWorkspaceBinding> {
  const { workspaceRef, environment, codeCheckout } = ticket.project
  const project = workspaceRef ? await sources.project(workspaceRef) : undefined
  const root = project && primaryRootOf(project)
  const workspace = project && {
    projectId: project.id,
    ...(root ? { root: { id: root.id, path: root.path } } : {}),
    ...(environment ? { environment } : {}),
  }
  if (!codeCheckout) return workspace ? { workspace } : {}
  const checkout = await sources.checkout(codeCheckout.checkoutId)
  if (!checkout) throw new Error("thread_handoff_code_checkout_missing")
  if (checkout.projectId && checkout.projectId !== (project?.id ?? null)) {
    throw new Error("thread_handoff_code_checkout_workspace_mismatch")
  }
  return { ...(workspace ? { workspace } : {}), workingDir: checkout.workingDir }
}

/** Return default lookup sources backed by local Dexie projects and task-workspace checkouts. */
export function defaultThreadHandoffBindingSources(): ThreadHandoffBindingSources {
  return {
    project: async (projectId) =>
      (await getAllProjects()).find((project) => project.id === projectId),
    checkout: async (checkoutId) => {
      const { getCodeCheckout } = await import("@/lib/task-workspace/client")
      return getCodeCheckout(checkoutId)
    },
  }
}

/** Dependencies required by `dispatchThreadHandoffCommand` to import and validate handoffs. */
export interface ThreadHandoffHostDispatchDependencies {
  importSession: (envelope: CanonicalSession, sessionId: string) => Promise<void>
  preflightEnvironment?: (ticket: ThreadHandoffTicket) => Promise<ThreadHandoffPreflightEnvironment>
  bindingSources?: ThreadHandoffBindingSources
  now?: () => number
}

/** Route a thread handoff RPC command to the local handoff service with fresh host-side preflight checks. */
export async function dispatchThreadHandoffCommand(
  command: ThreadHandoffCommand,
  payload: Record<string, unknown>,
  deps: ThreadHandoffHostDispatchDependencies
): Promise<unknown> {
  const now = deps.now?.() ?? Date.now()
  switch (command) {
    case "thread_handoff_offer":
      return offerThreadHandoff(payload.ticket as ThreadHandoffTicket, now)
    case "thread_handoff_preflight": {
      const ticket = payload.ticket as ThreadHandoffTicket
      const environment = await (
        deps.preflightEnvironment ?? buildThreadHandoffPreflightEnvironment
      )(ticket)
      return preflightThreadHandoff(ticket, environment, now)
    }
    case "thread_handoff_accept": {
      const offered = payload.ticket as ThreadHandoffTicket
      // NEVER trust the preflight that arrived on the wire. It is a statement
      // about THIS host's providers, credentials, workspaces, protocol version
      // and attachments, so only this host can make it — a peer that sends
      // `preflight: { ok: true }` would otherwise walk straight past every
      // check `buildThreadHandoffPreflightEnvironment` exists to run.
      const environment = await (
        deps.preflightEnvironment ?? buildThreadHandoffPreflightEnvironment
      )(offered)
      const preflight = preflightThreadHandoff(offered, environment, now)
      // Resolved here, from this host's own rows, before anything is
      // imported: a checkout id that does not resolve refuses the accept.
      const workspaceBinding = preflight.ok
        ? await resolveThreadHandoffWorkspaceBinding(offered, deps.bindingSources)
        : undefined
      return acceptThreadHandoff(
        {
          ticket: { ...offered, preflight },
          envelope: payload.envelope as CanonicalSession,
        },
        { now, importSession: deps.importSession, workspaceBinding }
      )
    }
    case "thread_handoff_commit": {
      if (payload.role === "source") {
        const committed = await commitThreadHandoff({
          ticketId: payload.ticketId as string,
          role: "source",
          acceptedProof: payload.acceptedProof as AcceptedThreadHandoffProof,
          at: now,
        })
        if (committed.correctedDeliveryFailure) {
          await recordHostDispatchCorrection(payload.ticketId as string, now)
        }
        return { ticket: committed.ticket, proof: committed.proof }
      }
      return commitThreadHandoff({
        ticketId: payload.ticketId as string,
        role: "target",
        sourceCommitProof: payload.sourceCommitProof as SourceCommitProof,
        at: now,
      })
    }
    case "thread_handoff_abort":
      return abortThreadHandoff({
        ticketId: payload.ticketId as string,
        role: payload.role as "source" | "target",
        // A peer reports what became of its own copy. "Could not be asked" is
        // this device's own decision and never arrives over the wire.
        peerDisposition:
          payload.peerDisposition === "not-accepted" || payload.peerDisposition === "deleted"
            ? payload.peerDisposition
            : undefined,
        at: now,
      })
    case "thread_handoff_status":
      return (
        (await getThreadHandoffTicket(
          payload.ticketId as string,
          payload.role as "source" | "target"
        )) ?? null
      )
  }
}
