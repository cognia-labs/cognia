import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"
import type {
  ContextPanelDefinition,
  ContextResource,
} from "@cognia/plugin-contract/types/context-workbench"
import type { Platform } from "@/lib/platform/detect"
import type { RuntimeConnectionState } from "@/lib/runtime/operation-availability"
import { resolveRuntimeRecovery } from "@/lib/runtime/recovery-resolver"
import { resolveSessionExecutionRoot, type SessionRootSubject } from "@/lib/workspace/session-root"

/**
 * Why a workbench tool cannot do its job here, declared by the panel itself.
 *
 * A panel whose `appliesTo` is true but that cannot work in this runtime used to
 * open on a line of text ("Workspace is not available") with no way forward,
 * and nothing before the click said so. The reason is now part of the panel
 * definition, so the rail tooltip, the "+" and layout menus, Quick Switch and
 * the dock's New Tab page all read the same answer instead of each guessing.
 *
 * Ordered by what blocks first: no Host at all, then a Host that is away, then
 * what the conversation is missing.
 */
export type ContextPanelUnavailableReason =
  /** This browser has no Host to run workspace tools on (no desktop, no pairing). */
  | "host-not-paired"
  /** A Host is paired but unreachable right now. */
  | "host-offline"
  /** No conversation is selected, so there is nothing to resolve a workspace from. */
  | "no-session"
  /** The conversation belongs to no workspace and has no execution root. */
  | "no-project"
  /** The conversation's workspace has no folder to open. */
  | "no-project-root"

/**
 * The one step that clears a reason, where one applies. Plain data, never a
 * closure: the catalogue is published outside the workbench (Quick Switch, the
 * New Tab page) and every surface runs it through the same runner.
 */
export type ContextPanelRecovery =
  | {
      /** Pair a Host, or bring a paired one back. */
      kind: "connect-host"
      intent: "pair" | "reconnect"
      destination: { kind: "route"; href: string } | { kind: "local-settings" }
    }
  | {
      /** Open the workspace manager on this workspace to add a folder. */
      kind: "configure-project"
      projectId: string
    }
  | {
      /**
       * Move the conversation into a workspace. Needs a choice of workspace, so
       * it is offered in the panel body (the existing "Move to workspace" menu),
       * not as a one-shot menu entry.
       */
      kind: "link-project"
      sessionId: string
    }

export interface ContextPanelUnavailability {
  reason: ContextPanelUnavailableReason
  recovery?: ContextPanelRecovery
}

/** Recoveries a menu entry can run in one step. */
export type DirectContextPanelRecovery = Extract<
  ContextPanelRecovery,
  { kind: "connect-host" | "configure-project" }
>

export function isDirectRecovery(
  recovery: ContextPanelRecovery | undefined
): recovery is DirectContextPanelRecovery {
  return recovery?.kind === "connect-host" || recovery?.kind === "configure-project"
}

/**
 * A host-declared panel: the plugin contract's definition plus its availability.
 *
 * Host-side on purpose. `ContextPanelDefinition` belongs to
 * `@cognia/plugin-contract`, whose sources are pinned by the plugin authoring
 * kit; plugin panels keep their existing gate (`appliesTo` plus the permission
 * filter) and simply never report a reason.
 */
export interface HostContextPanelDefinition extends ContextPanelDefinition {
  /**
   * Why this panel cannot work for `resource` right now, or `null` when it can.
   * The panel stays listed and reachable; the workbench draws the reason and its
   * recovery instead of the renderer while it is set.
   */
  unavailable?: (resource: ContextResource) => ContextPanelUnavailability | null
}

/** A panel's declared availability; registry (plugin) panels never declare one. */
export function panelUnavailability(
  panel: ContextPanelDefinition,
  resource: ContextResource
): ContextPanelUnavailability | null {
  const declare = (panel as HostContextPanelDefinition).unavailable
  return declare ? declare(resource) : null
}

/** Stable text form, for memo keys and change detection. */
export function unavailabilityKey(unavailability: ContextPanelUnavailability | null): string {
  if (!unavailability) return ""
  const { reason, recovery } = unavailability
  if (!recovery) return reason
  switch (recovery.kind) {
    case "connect-host":
      return `${reason}|${recovery.kind}|${recovery.intent}|${
        recovery.destination.kind === "route" ? recovery.destination.href : "local-settings"
      }`
    case "configure-project":
      return `${reason}|${recovery.kind}|${recovery.projectId}`
    case "link-project":
      return `${reason}|${recovery.kind}|${recovery.sessionId}`
  }
}

export interface HostAvailabilityFacts {
  /** `hasWorkspaceFsBackend()`: the desktop, or a browser holding a pairing. */
  workspaceBackend: boolean
  /** The runtime snapshot's target kind; `null` on a native Host (desktop). */
  targetKind: string | null
  connectionState: RuntimeConnectionState
  platform: Platform
}

function connectHost(
  intent: "pair" | "reconnect",
  platform: Platform
): ContextPanelRecovery | undefined {
  // The same routing every runtime notice uses: `/pair?mode=add` to pair,
  // `/pair?mode=recover` to bring a Host back, Settings on the desktop.
  const destination = resolveRuntimeRecovery(
    intent === "pair"
      ? { state: "requires-pairing", reason: "companion-not-paired" }
      : { state: "offline", reason: "connection-offline" },
    platform
  )
  if (destination.kind === "none") return undefined
  return {
    kind: "connect-host",
    intent,
    destination:
      destination.kind === "route"
        ? { kind: "route", href: destination.href }
        : { kind: "local-settings" },
  }
}

function unavailable(
  reason: ContextPanelUnavailableReason,
  recovery: ContextPanelRecovery | undefined
): ContextPanelUnavailability {
  return recovery ? { reason, recovery } : { reason }
}

/**
 * Whether tools that run against the Host's filesystem can reach one.
 *
 * Only a paired Host that is *offline* counts as away: `connecting` is the
 * normal state for a moment after every boot and reconnect, and flagging it
 * would make the rail flicker on each one.
 */
export function resolveHostAvailability(
  facts: HostAvailabilityFacts
): ContextPanelUnavailability | null {
  if (!facts.workspaceBackend) {
    return unavailable("host-not-paired", connectHost("pair", facts.platform))
  }
  if (facts.targetKind === "companion" && facts.connectionState === "offline") {
    return unavailable("host-offline", connectHost("reconnect", facts.platform))
  }
  return null
}

export interface WorkspaceAvailabilityFacts extends HostAvailabilityFacts {
  sessionId: string | null
  session: SessionRootSubject | null | undefined
  projects: readonly Pick<Project, "id" | "roots">[]
  /** A workspace dialog host is listening (`hasWorkspaceDialogHost()`). */
  projectDialogs: boolean
  /** The existing "Move to workspace" menu has somewhere to move this conversation. */
  canMoveToWorkspace: boolean
}

/**
 * The project workspace panel's availability: the Host first, then the
 * conversation's workspace and folder — the same order `DockWorkspace` checks
 * them in, so the reason the rail shows is the one the panel would have shown.
 *
 * A conversation without a workspace but with an execution root of its own (a
 * managed task copy) is not flagged: the editor follows that root.
 */
export function resolveWorkspaceAvailability(
  facts: WorkspaceAvailabilityFacts
): ContextPanelUnavailability | null {
  const host = resolveHostAvailability(facts)
  if (host) return host
  if (!facts.sessionId) return unavailable("no-session", undefined)
  // The session row may still be loading; say nothing until it is here rather
  // than flash "no project" for a conversation that has one.
  if (!facts.session) return null
  const { project, root } = resolveSessionExecutionRoot(facts.session, facts.projects)
  if (root) return null
  if (!project) {
    return unavailable(
      "no-project",
      facts.canMoveToWorkspace ? { kind: "link-project", sessionId: facts.sessionId } : undefined
    )
  }
  // `root` above already took the workspace's primary folder, so a workspace
  // reaching here has none to open.
  return unavailable(
    "no-project-root",
    facts.projectDialogs ? { kind: "configure-project", projectId: project.id } : undefined
  )
}
