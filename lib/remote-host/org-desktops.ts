/**
 * Members' desktops on an organization's own Host (ADR-0276).
 *
 * A member asks for a desktop, looks at it and gives it back; an owner or
 * admin sees how much of the Host the desktops use, sets what they may reach
 * and pauses or ends one, but never sees a screen. Every call goes over the
 * Host's management channel without an admin lease: the Host derives the
 * person and the organization from the sign-in and re-checks both on every
 * call.
 *
 * A Host offers no desktops until its operator turns them on, and an older one
 * does not know the commands. Both read as `notOffered`, which the section
 * says instead of showing controls.
 */

import {
  withManagementChannel,
  type ManagementChannelDeps,
} from "@/lib/remote-host/management-channel"
import type {
  RemoteDesktopHostRef,
  RemoteDesktopSessionMode,
  RemoteDesktopSessionOpened,
} from "@/lib/remote-desktop/types"

/** The Host itself as the provider, not a cloud one it has an account with. */
export const ORG_DESKTOP_PROVIDER = "organization-host"

/** What a member can ask for; the Host refuses more than an hour. */
export const ORG_DESKTOP_SECONDS = [1800, 3600] as const

/** How long before a desktop pauses or shuts down its member is told. */
export const ORG_DESKTOP_WARNING_MS = 2 * 60_000

const STATES = [
  "quoted",
  "reserved",
  "provisioning",
  "verified",
  "active",
  "paused",
  "destroying",
  "pending_reconcile",
  "settled",
  "quarantined",
] as const

export type OrgDesktopState = (typeof STATES)[number]
export type OrgDesktopIsolation = "gvisor" | "microvm"

/** What a desktop used and what happens to it next. Times are Unix ms. */
export interface OrgDesktopUsage {
  /** `null` when it is not running, or will not pause before its end. */
  pausesAtMs: number | null
  stopsAtMs: number | null
  startedAtMs: number | null
  pausedAtMs: number | null
  /** Time spent paused so far, without the pause it is in. */
  pausedMs: number
  cpuMillis: number
  memoryMib: number
}

/** The caller's own desktop. */
export interface OrgDesktop {
  id: string
  generation: number
  state: OrgDesktopState
  deadlineMs: number
  persistenceMode: "encrypted_member_volume" | "ephemeral_ack_by_owner"
  usage: OrgDesktopUsage | null
}

/** What is kept of the caller between two desktops: their files, encrypted. */
export interface OrgDesktopDisk {
  generation: number
  /** Confirmed, and not finished yet. It can no longer be opened. */
  deleting: boolean
}

export interface MyOrgDesktops {
  /** Those that are not over yet. */
  desktops: OrgDesktop[]
  disk: OrgDesktopDisk | null
}

/** The disk of somebody who left or was paused. Nobody can open it again. */
export interface SealedDesktopDisk {
  ownerId: string
  /** Empty when the organization has no name for them. */
  ownerName: string
  generation: number
  /** Nobody can delete it before then, and nothing deletes it by itself after. */
  keptUntilMs: number
  deleting: boolean
}

export interface OrgDesktopOffer {
  id: string
  providerConfigId: string
  currency: string
  /** 0 on an organization's own Host: its use is counted, not priced. */
  maximumCostCents: number
  expiresAt: number
  lifetimeSeconds: number
  idleTimeoutSeconds: number
  persistenceMode: OrgDesktop["persistenceMode"]
}

/** One member's desktop as an administrator sees it: never its content. */
export interface OrgDesktopEntry {
  id: string
  generation: number
  ownerId: string
  state: OrgDesktopState
  deadlineMs: number
  usage: OrgDesktopUsage
}

export interface OrgDesktopRoom {
  /** `null` when the Host sets no limit. */
  limit: number | null
  held: number
}

export interface OrgDesktopOverview {
  /** How many desktops the Host runs at once. */
  limit: number
  desktopCpuMillis: number
  desktopMemoryMib: number
  /** `null` while the Host cannot say what is left. */
  capacity: { cpuMillis: OrgDesktopRoom; memoryMib: OrgDesktopRoom; waiting: number } | null
  isolation: OrgDesktopIsolation
  requiredIsolation: OrgDesktopIsolation
  /** `null` while the Host cannot reach the part that enforces them. */
  allowedDomains: { revision: number; domains: string[] } | null
  desktops: OrgDesktopEntry[]
  /** `null` while the Host cannot ask who left; absent from an older Host. */
  disks?: SealedDesktopDisk[] | null
}

export interface OrgDesktopChange {
  requiredIsolation?: OrgDesktopIsolation
  /** Replaces the list, only if it is still at the revision that was read. */
  allowedDomains?: { revision: number; domains: string[] }
}

export interface OrgDesktopDeps {
  channel?: ManagementChannelDeps
}

export interface OrgDesktopRef {
  id: string
  generation: number
}

function call<T>(
  hostRef: string,
  command: string,
  args: Record<string, unknown>,
  deps: OrgDesktopDeps
): Promise<T> {
  return withManagementChannel(
    hostRef,
    (lease) => lease.transport.call<T>(command, args),
    deps.channel
  )
}

/** A refusal this client makes itself, in the words the Host uses. */
export class OrgDesktopError extends Error {
  constructor(readonly code: string) {
    super(code)
    this.name = "OrgDesktopError"
  }
}

/**
 * The caller's desktops and disk. Anything but a member's list (a Host with
 * one user answers with its owner's cloud desktops) is not an organization's
 * desktop service.
 */
export async function listMyDesktops(
  hostRef: string,
  deps: OrgDesktopDeps = {}
): Promise<MyOrgDesktops> {
  const answer = await call<{
    scope?: unknown
    desktops?: unknown
    disk?: OrgDesktopDisk | null
  } | null>(hostRef, "managed_desktop_list", {}, deps)
  if (answer?.scope !== "member" || !Array.isArray(answer.desktops)) {
    throw new OrgDesktopError("managed_desktop_member_disabled")
  }
  const rows = answer.desktops as OrgDesktop[]
  if (rows.some((row) => !STATES.includes(row?.state))) {
    // A state from a newer Host: showing it as anything else would be a guess.
    throw new OrgDesktopError("remote_desktop_host_outdated")
  }
  return {
    desktops: rows.filter((row) => row.state !== "settled"),
    // An older Host keeps disks too, but has no way to delete one.
    disk: answer.disk ?? null,
  }
}

export function offerDesktop(
  hostRef: string,
  lifetimeSeconds: number,
  deps: OrgDesktopDeps = {}
): Promise<OrgDesktopOffer> {
  return call(
    hostRef,
    "managed_desktop_quote",
    { providerConfigId: ORG_DESKTOP_PROVIDER, lifetimeSeconds },
    deps
  )
}

/**
 * Accept an offer. Consent is recorded first and spent by the request, so the
 * same offer never makes two desktops, also when the answer is lost.
 */
export async function acceptDesktop(
  hostRef: string,
  offer: Pick<OrgDesktopOffer, "id" | "providerConfigId">,
  deps: OrgDesktopDeps = {}
): Promise<void> {
  const { id: quoteId, providerConfigId } = offer
  const consent = await call<{ id: string }>(
    hostRef,
    "managed_desktop_authorize",
    { providerConfigId, quoteId, action: "create" },
    deps
  )
  await call(
    hostRef,
    "managed_desktop_create",
    { providerConfigId, quoteId, authorizationId: consent.id, idempotencyKey: consent.id },
    deps
  )
}

/** End a desktop: one's own, or as an administrator any member's. */
export async function endDesktop(
  hostRef: string,
  desktop: OrgDesktopRef,
  deps: OrgDesktopDeps = {}
): Promise<void> {
  await call(
    hostRef,
    "managed_desktop_delete",
    { desktopId: desktop.id, generation: desktop.generation },
    deps
  )
}

/** Destroy the caller's own disk. `false` when the Host is still at it. */
export async function deleteMyDisk(
  hostRef: string,
  disk: Pick<OrgDesktopDisk, "generation">,
  deps: OrgDesktopDeps = {}
): Promise<boolean> {
  const { deleted } = await call<{ deleted: boolean }>(
    hostRef,
    "managed_desktop_disk_delete",
    { generation: disk.generation },
    deps
  )
  return deleted
}

/** Confirm, as an administrator, that a sealed disk is destroyed. */
export function deleteSealedDisk(
  hostRef: string,
  disk: Pick<SealedDesktopDisk, "ownerId" | "generation">,
  deps: OrgDesktopDeps = {}
): Promise<OrgDesktopOverview> {
  return call(
    hostRef,
    "managed_desktop_org_disk_delete",
    { ownerId: disk.ownerId, generation: disk.generation },
    deps
  )
}

export function orgDesktops(
  hostRef: string,
  deps: OrgDesktopDeps = {}
): Promise<OrgDesktopOverview> {
  return call(hostRef, "managed_desktop_org_get", {}, deps)
}

export function changeOrgDesktops(
  hostRef: string,
  change: OrgDesktopChange,
  deps: OrgDesktopDeps = {}
): Promise<OrgDesktopOverview> {
  return call(hostRef, "managed_desktop_org_set", { ...change }, deps)
}

export function pauseDesktopFor(
  hostRef: string,
  desktop: OrgDesktopRef,
  deps: OrgDesktopDeps = {}
): Promise<OrgDesktopOverview> {
  return call(
    hostRef,
    "managed_desktop_org_pause",
    { desktopId: desktop.id, generation: desktop.generation },
    deps
  )
}

export function orgDesktopTarget(id: string): `managed-desktop:${string}` {
  return `managed-desktop:${id}`
}

/**
 * Opens the screen for the shared desktop viewer.
 *
 * Opening a paused desktop lets it go on, and the viewer opens again by itself
 * after an interruption. Without the check here, the pause would be what the
 * viewer recovers from, and an unused desktop would run until its end. So only
 * the first open, which the member asked for, may wake the desktop.
 */
export function orgDesktopOpener(
  desktop: OrgDesktopRef,
  onRefused: (error: unknown, mode: RemoteDesktopSessionMode) => void,
  deps: OrgDesktopDeps = {}
) {
  let opened = false
  return async (
    host: RemoteDesktopHostRef,
    input: { targetId: string; bindingId: string; mode: RemoteDesktopSessionMode }
  ): Promise<RemoteDesktopSessionOpened> => {
    try {
      if (host.kind !== "remote") throw new OrgDesktopError("managed_desktop_member_disabled")
      if (opened) {
        const now = await call<OrgDesktop>(
          host.hostRef,
          "managed_desktop_health",
          { desktopId: desktop.id, generation: desktop.generation },
          deps
        )
        if (now.state !== "active") throw new OrgDesktopError("member_desktop_not_running")
      }
      const session = await call<RemoteDesktopSessionOpened>(
        host.hostRef,
        "remote_desktop_session_open",
        // One person at a time: control is asked for, never taken over.
        { targetId: input.targetId, bindingId: input.bindingId, mode: input.mode, takeover: false },
        deps
      )
      opened = true
      return session
    } catch (error) {
      onRefused(error, input.mode)
      throw error
    }
  }
}

/** Host refusals by the message that explains them. */
const REFUSALS = {
  notOffered: [
    "managed_desktop_member_disabled",
    "managed_desktop_member_provider_unqualified",
    "managed_desktop_member_action_unavailable",
    "managed_desktop_host_unavailable",
    "org_scope_unavailable",
    "unknown_command",
    "command_transport_forbidden",
  ],
  notPermitted: [
    "managed_desktop_member_identity_required",
    "managed_desktop_member_binding_required",
    "host_surface_forbidden",
    "host_principal_unbound",
    "member_desktop_not_permitted",
  ],
  notAdmin: ["managed_desktop_forbidden"],
  outdated: ["remote_desktop_host_outdated"],
  onePerMember: ["member_desktop_cap_reached"],
  hostFull: ["member_desktop_host_full", "member_desktop_capacity_unknown"],
  isolationUnavailable: ["member_desktop_isolation_unavailable"],
  offerExpired: [
    "member_desktop_offer_changed",
    "member_desktop_offer_expired",
    "member_desktop_offer_invalid",
    "member_desktop_consent_invalid",
    "member_desktop_consent_spent",
  ],
  ledgerUnavailable: ["member_desktop_ledger_unavailable"],
  notRunning: ["member_desktop_not_running"],
  programsClosed: ["member_desktop_programs_closed"],
  changed: [
    "member_desktop_state_changed",
    "managed_desktop_not_found",
    "desktop_reconciliation_required",
  ],
  diskInUse: ["member_desktop_disk_in_use", "desktop_disk_in_use"],
  diskRetained: ["member_desktop_disk_retained"],
  diskInMembership: ["member_desktop_disk_in_membership"],
  diskGone: ["member_desktop_disk_not_found"],
  diskDeleting: ["desktop_disk_being_deleted"],
  controlBusy: ["remote_desktop_control_busy"],
  viewerRefused: ["remote_desktop_member_binding_required", "managed_desktop_viewer_refused"],
  domainsChanged: ["desktop_domains_changed"],
  domainsInvalid: ["desktop_domains_invalid"],
  domainsUnavailable: ["desktop_domains_unavailable"],
  settingsUnreadable: ["member_desktop_settings_unreadable"],
} as const

export type OrgDesktopRefusal = keyof typeof REFUSALS

const BY_CODE = new Map<string, OrgDesktopRefusal>(
  (Object.keys(REFUSALS) as OrgDesktopRefusal[]).flatMap((refusal) =>
    REFUSALS[refusal].map((code) => [code, refusal] as const)
  )
)

/** Every refusal that has words, for the test that checks both languages. */
export const ORG_DESKTOP_REFUSALS = Object.keys(REFUSALS) as OrgDesktopRefusal[]

/**
 * Why the Host refused, or `null` for anything it has no code for. The code
 * may arrive as the error's own or inside its text, depending on the carrier.
 */
export function orgDesktopRefusal(error: unknown): OrgDesktopRefusal | null {
  const { code, message } =
    typeof error === "object" && error !== null
      ? (error as { code?: unknown; message?: unknown })
      : { code: undefined, message: error }
  for (const text of [code, message]) {
    if (typeof text !== "string") continue
    for (const word of text.match(/[a-z]+(?:_[a-z]+)+/g) ?? []) {
      const refusal = BY_CODE.get(word)
      if (refusal) return refusal
    }
  }
  return null
}

/** Domains as typed: one to a line, or separated by commas or spaces. */
export function parseDomains(text: string): string[] {
  return [
    ...new Set(
      text
        .split(/[\s,]+/)
        .map((domain) => domain.trim().toLowerCase())
        .filter(Boolean)
    ),
  ]
}

/** Time a desktop has been in use: running, without its pauses. */
export function runningMs(usage: OrgDesktopUsage, now: number): number {
  if (usage.startedAtMs === null) return 0
  const until = usage.pausedAtMs ?? now
  return Math.max(0, until - usage.startedAtMs - usage.pausedMs)
}
