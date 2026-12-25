/**
 * Computes which chapters a device record displays and in what order.
 *
 * Ordering is per device kind and task-first: primary owner actions lead
 * (e.g. grants for a phone, workspaces and routing for a remote host),
 * descriptive records follow, and diagnostic capability matrices close.
 *
 * Chapters that do not apply to a given device kind (such as sandbox or
 * workspaces on a phone, or Access on a host) are omitted as standalone cards
 * and consolidated into {@link DeviceSectionPlan.notApplicable} at the end.
 *
 * Kept pure so the rendered chapters and jump navigation consume the exact
 * same plan and a nav entry can never point at an unrendered card.
 *
 * Layout is intentionally single-column (like scheduler task detail) to
 * preserve strict task-first ordering without vertical gaps or reordered
 * half-width tiles.
 */

import { manifestIsPersonPartition } from "@/lib/platform/host-feature-manifest"
import type { DiscoveryHostRef } from "@/lib/plugin/discovery/client"
import { hostOffersDiscovery } from "@/lib/plugin/discovery/host-support"
import type { RemoteDesktopHostRef } from "@/lib/remote-desktop/types"
import type { HostRuntimeSnapshot } from "@/lib/runtime/operation-availability"

import { dispatchTargetRef } from "./build-device-rows"
import { deviceLacksCapability } from "@/lib/platform/host-feature-manifest"
import type { DeviceKind, DeviceRow } from "./types"

export type DeviceSectionId =
  | "always-on"
  | "host-secrets"
  | "org-models"
  | "org-desktops"
  | "host-updates"
  | "host-runtimes"
  | "host-system"
  | "host-install"
  | "ssh"
  | "files"
  | "access"
  | "wan"
  | "routing"
  | "shell-tiers"
  | "sandbox"
  | "workspaces"
  | "other-tools"
  | "identity"
  | "presence"
  | "event-plane"
  | "capabilities"
  | "dispatch"
  | "placement"
  | "remote-desktop"

export interface DevicePlannedSection {
  id: DeviceSectionId
}

/** What a card would have said had it rendered, as one row of a shared record. */
export type DeviceNotApplicableId =
  | ManagedHostSectionId
  | "capabilities"
  | "access"
  | "sandbox"
  | "workspaces"
  | "runtime"
  | "remote-desktop"
  | "dispatch"
  | "placement"

export interface DeviceNotApplicable {
  id: DeviceNotApplicableId
  /** Full key under the `devices` namespace for the row label. */
  labelKey: string
  /** Full key under the `devices` namespace for the sentence. */
  reasonKey: string
}

export interface DeviceSectionPlan {
  sections: DevicePlannedSection[]
  notApplicable: DeviceNotApplicable[]
}

/**
 * The Host-management sections whose every read needs a device grant, and the
 * grant: the capability of the commands each one calls
 * (`protocol/companion-commands.json`). A device the Host says lacks it would
 * only be refused (`missing_capability`), on every visit and every focus, so
 * the section says why instead of rendering an error. Organization models are
 * absent on purpose: the Host admits those by org role, not by device grant.
 */
export const MANAGED_HOST_SECTION_GRANT = Object.freeze({
  "host-secrets": "secret.manage",
  "host-updates": "host.admin",
  "host-runtimes": "host.admin",
  "host-system": "performance.observe",
} as const)

export type ManagedHostSectionId = keyof typeof MANAGED_HOST_SECTION_GRANT

/** The sentence a section the device lacks the grant for says, per grant. */
const MISSING_GRANT_REASON: Record<
  (typeof MANAGED_HOST_SECTION_GRANT)[ManagedHostSectionId],
  string
> = {
  "secret.manage": "notApplicable.missingGrant.secretManage",
  "host.admin": "notApplicable.missingGrant.hostAdmin",
  "performance.observe": "notApplicable.missingGrant.performanceObserve",
}

/** The label each managed section carries in the record: its own title. */
const MANAGED_HOST_SECTION_LABEL: Record<ManagedHostSectionId, string> = {
  "host-secrets": "hostSecrets.title",
  "host-updates": "hostUpdates.title",
  "host-runtimes": "hostRuntimes.title",
  "host-system": "hostSystem.title",
}

const MANAGED_HOST_SECTIONS = Object.keys(MANAGED_HOST_SECTION_GRANT) as ManagedHostSectionId[]

/** The anchor the not-applicable record carries, for the jump navigation. */
export const NOT_APPLICABLE_SECTION_ID = "not-applicable"

/**
 * Task-first order per kind. A section listed here still only renders when
 * {@link isApplicable} says it has something to show.
 *
 *  * `local` What this window runs on: where calls land, which shells and
 *    machines it has, which worktrees, which other screens it reaches. Its
 *    identity is the least interesting thing about it.
 *  * `paired-device` What the phone may do here, then whether it can be
 *    reached at all, then who it is.
 *  * `remote-host` The always-on work it runs for this device, then its
 *    worktrees and whether it owns timing. Connecting lives in the masthead,
 *    so the first card is already about using it.
 *  * `worker` Nothing to configure: who it is and what it has been sent.
 *  * `ssh-host` The connection record and the files are the whole machine.
 */
const ORDER: Record<DeviceKind, readonly DeviceSectionId[]> = {
  local: [
    "routing",
    "shell-tiers",
    "workspaces",
    "other-tools",
    "sandbox",
    "remote-desktop",
    "identity",
    "presence",
    "event-plane",
    "capabilities",
    "dispatch",
    "placement",
  ],
  "paired-device": [
    "access",
    "wan",
    "presence",
    "event-plane",
    "identity",
    "dispatch",
    "capabilities",
    "placement",
  ],
  "remote-host": [
    "always-on",
    "host-secrets",
    "org-models",
    "org-desktops",
    "host-updates",
    "host-runtimes",
    "sandbox",
    "workspaces",
    "other-tools",
    "remote-desktop",
    "routing",
    "shell-tiers",
    "identity",
    "host-system",
    "host-install",
    "presence",
    "event-plane",
    "capabilities",
    "dispatch",
    "placement",
  ],
  worker: ["identity", "presence", "event-plane", "dispatch", "placement", "capabilities"],
  "ssh-host": ["ssh", "files", "identity", "presence"],
}

/**
 * Whether the scheduled-timing switch can be honoured for this row.
 *
 * `ExecutionAuthorityConfig.hostId` is a `RemoteHost.id`, or null for self. A
 * phone or a worker cannot be named, and a `/pair` Host has its `hostId`
 * stripped because the store cannot address it.
 */
/**
 * The ref a host's management channel is opened with (ADR-0224): its
 * remote-host store id, or, for the `/pair` Host this app is connected to, its
 * `companion:<hostId>` row ref (`lib/remote-host/target-transport.ts`). A
 * `/pair` Host the app is not routed to cannot be reached, so it has none.
 */
export function managementRefOf(row: DeviceRow): string | null {
  if (row.kind !== "remote-host") return null
  if (row.hostId) return row.hostId
  return row.ref.startsWith("companion:") && row.runtime.isRoutingTarget ? row.ref : null
}

/** Whether this row's manifest came from a person brain on a multi-tenant Host. */
function servesPersonPartition(row: DeviceRow): boolean {
  return manifestIsPersonPartition(row.featureManifest)
}

/**
 * What the runtime snapshot says of this device's grants on the `/pair` Host,
 * for its row while the row has no manifest of its own
 * ({@link DeviceRow.pairedHostGrants}): `"pending"` before the boot provider
 * has negotiated the manifest, the grants once it has, and nothing for a Host
 * whose manifest was incompatible (unknown: the Host's refusal decides).
 */
export function pairedHostGrantsFrom(
  host: HostRuntimeSnapshot | undefined
): "pending" | readonly string[] | undefined {
  if (!host) return "pending"
  return host.compatible ? host.grants : undefined
}

/** The grants a managed section is judged against; undefined when unknown. */
function declaredGrants(row: DeviceRow): readonly string[] | undefined {
  const manifest = row.featureManifest
  // Only a v2 manifest names the grants; a v1 one leaves them unknown.
  if (manifest) return manifest.schemaVersion === 2 ? manifest.deviceGrants : undefined
  const paired = row.pairedHostGrants
  return paired === undefined || paired === "pending" ? undefined : paired
}

/**
 * Whether this device's grants on the Host are still being read. A managed
 * section waits rather than asking, since a device without the grant would be
 * refused the moment before the manifest said so.
 */
function grantsPending(row: DeviceRow): boolean {
  return !row.featureManifest && row.pairedHostGrants === "pending"
}

/**
 * Whether the Host told this device it lacks the grant a managed section
 * needs. Unknown grants still see the section (the Host's refusal stays the
 * answer).
 */
function lacksManagedGrant(row: DeviceRow, id: ManagedHostSectionId): boolean {
  return deviceLacksCapability(declaredGrants(row), MANAGED_HOST_SECTION_GRANT[id])
}

export function canOwnTiming(row: DeviceRow): boolean {
  return row.kind === "local" || (row.kind === "remote-host" && Boolean(row.hostId))
}

/**
 * The Host whose "Other tools" this row can show (ADR-0279), or `undefined`.
 * This window's own plugins answer for the Host it is routed to, so the local
 * row has an answer only while that is this machine.
 */
export function discoveryHostOf(row: DeviceRow): DiscoveryHostRef | undefined {
  if (row.kind === "local") {
    return row.remoteDesktopHost === true && row.runtime.isRoutingTarget ? null : undefined
  }
  const hostRef = managementRefOf(row)
  return hostRef && hostOffersDiscovery(row.featureManifest) ? hostRef : undefined
}

/** What the page has asked the Host about, beyond the row itself. */
export interface DeviceSectionFacts {
  /** A plugin on the Host can add a source, or one is already there. */
  otherTools?: boolean
}

function isApplicable(
  row: DeviceRow,
  id: DeviceSectionId,
  facts: DeviceSectionFacts = {}
): boolean {
  switch (id) {
    case "always-on":
      // Moving work names the host by its store id; a `/pair` host has none,
      // and a client paired to it already runs everything there.
      return row.kind === "remote-host" && Boolean(row.hostId)
    // Secrets and updates go over the host's management channel (ADR-0224
    // A6, A10), which reaches a store host and the connected `/pair` Host.
    case "host-secrets":
    case "host-updates":
    // So do its brain's runtimes (ADR-0059); a desktop host says why it
    // has none to show.
    case "host-runtimes":
    // The Host's own system details travel the same channel.
    case "host-system":
      // Each needs its own device grant; a device the Host says lacks it is
      // told why in the shared record instead.
      // A device whose grants are still being read waits for them.
      return Boolean(managementRefOf(row)) && !grantsPending(row) && !lacksManagedGrant(row, id)
    // An organization's model keys and agents live on a multi-tenant Host
    // (plan §9b, P6), which declares itself through the person brain that
    // serves this device's manifest.
    case "org-models":
    // So do the desktops it gives its members (ADR-0276).
    case "org-desktops":
      return Boolean(managementRefOf(row)) && servesPersonPartition(row)
    // The machine a Host was installed on by this desktop (ADR-0235).
    case "host-install":
      return row.kind === "remote-host" && Boolean(row.installBinding)
    case "ssh":
    case "files":
      return row.kind === "ssh-host"
    case "access":
      return row.kind === "paired-device"
    case "wan":
      return row.kind === "paired-device" && Boolean(row.wan)
    case "routing":
      return canOwnTiming(row) || row.runtime.isRoutingTarget
    case "shell-tiers":
      return row.runtime.shellTiers.length > 0
    case "sandbox":
      return Boolean(managementRefOf(row)) || row.runtime.sandbox.support === "supported"
    case "workspaces":
      return row.runtime.workspaces.support !== "unsupported"
    case "other-tools":
      return facts.otherTools === true && discoveryHostOf(row) !== undefined
    case "identity":
    case "presence":
      return true
    case "event-plane":
      return Boolean(row.presence)
    case "capabilities":
      return row.capabilities.length > 0
    case "dispatch":
      return Boolean(dispatchTargetRef(row))
    case "placement":
      return row.kind !== "ssh-host"
    case "remote-desktop":
      return remoteDesktopHostOf(row) !== null
  }
}

/**
 * The Host whose remote desktops a row lists (ADR-0234): the
 * desktop's own, or a Host reached over its management channel. Targets,
 * their credentials and the bridge live on that Host; a phone or a browser
 * has none of its own.
 */
export function remoteDesktopHostOf(row: DeviceRow): RemoteDesktopHostRef | null {
  if (row.kind === "local") return row.remoteDesktopHost === true ? { kind: "local" } : null
  const hostRef = managementRefOf(row)
  return hostRef ? { kind: "remote", hostRef } : null
}

/**
 * The record of cards that did not render, in the order a reader would have
 * met them.
 *
 * An SSH host gets one `runtime` row for sandbox and workspaces together,
 * because `sshShellOnly` is one sentence answering both; every other kind
 * gets the reason each runtime surface carries on the row itself.
 */
function notApplicableFor(row: DeviceRow): DeviceNotApplicable[] {
  const entries: DeviceNotApplicable[] = []
  // First: they lead a remote host's page, and they are the rows a reader came
  // to do something with.
  if (managementRefOf(row)) {
    for (const id of MANAGED_HOST_SECTIONS) {
      if (!lacksManagedGrant(row, id)) continue
      entries.push({
        id,
        labelKey: MANAGED_HOST_SECTION_LABEL[id],
        reasonKey: MISSING_GRANT_REASON[MANAGED_HOST_SECTION_GRANT[id]],
      })
    }
  }
  if (!isApplicable(row, "capabilities")) {
    entries.push({
      id: "capabilities",
      labelKey: "capabilities.title",
      reasonKey: `capabilities.noVocabulary.${row.kind}`,
    })
  }
  if (!isApplicable(row, "access")) {
    entries.push({
      id: "access",
      labelKey: "access.title",
      reasonKey: `access.notApplicable.${row.kind}`,
    })
  }
  if (row.kind === "ssh-host") {
    entries.push({
      id: "runtime",
      labelKey: "notApplicable.runtime",
      reasonKey: "runtime.reason.sshShellOnly",
    })
  } else {
    if (!isApplicable(row, "sandbox")) {
      entries.push({
        id: "sandbox",
        labelKey: "runtime.sandbox",
        reasonKey: `runtime.reason.${row.runtime.sandbox.reasonKey ?? "sandboxNotHosted"}`,
      })
    }
    if (!isApplicable(row, "workspaces")) {
      entries.push({
        id: "workspaces",
        labelKey: "runtime.workspaces",
        reasonKey: `runtime.reason.${row.runtime.workspaces.reasonKey ?? "workspaceNotHosted"}`,
      })
    }
  }
  // Only the local row is asked: a phone or a browser opens remote desktops
  // through the Host it is paired to, on that Host's own page.
  if (row.kind === "local" && !isApplicable(row, "remote-desktop")) {
    entries.push({
      id: "remote-desktop",
      labelKey: "remoteDesktop.title",
      reasonKey: "remoteDesktop.viaHost",
    })
  }
  if (!isApplicable(row, "dispatch")) {
    entries.push({
      id: "dispatch",
      labelKey: "activity.dispatch",
      reasonKey: "activity.dispatchNotAddressable",
    })
  }
  if (!isApplicable(row, "placement")) {
    entries.push({
      id: "placement",
      labelKey: "activity.placement",
      reasonKey: "activity.providesNothing",
    })
  }
  return entries
}

export function planDeviceSections(
  row: DeviceRow,
  facts: DeviceSectionFacts = {}
): DeviceSectionPlan {
  const sections = ORDER[row.kind]
    .filter((id) => isApplicable(row, id, facts))
    .map((id) => ({ id }))
  return { sections, notApplicable: notApplicableFor(row) }
}
