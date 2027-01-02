import type {
  HostFeatureLimits,
  HostFeatureManifest,
  PersonAgentsManifest,
} from "@/lib/platform/host-feature-manifest"
import { deviceGrantAnswer, deviceLacksCapability } from "@/lib/platform/host-feature-manifest"
import { getCommandDescriptor } from "@/lib/tauri/command-descriptors"
import type { RuntimeTarget } from "./runtime-target"

export type VaultState = "unavailable" | "locked" | "unlocked"
export type RuntimeConnectionState = "online" | "connecting" | "offline"

export interface HostRuntimeSnapshot {
  botAutomation?: true
  /** False when the client and host have no compatible manifest version. */
  compatible: boolean
  /** The shell the host runs in. A plugin that runs on one may not on the other. */
  platform?: HostFeatureManifest["platform"]
  /** Exact command operations advertised as implemented and healthy. */
  operations: readonly string[]
  /**
   * Command-manifest capability grants currently held by this device, as the
   * Host's manifest names them. Absent when the Host did not say: unknown,
   * and the Host's refusal decides (ADR-0253).
   */
  grants?: readonly string[]
  /**
   * Ceilings the host published with its manifest.
   *
   * Carried because a client that guesses them discovers the real ones one
   * refusal at a time — an attachment picker that stages six files against a
   * host that takes two is worse than one that offers two. Absent for a V1
   * manifest, and for any host that published no limits.
   */
  limits?: HostFeatureLimits
  /**
   * The scope this Host's host-state lives under, as the Host declared it.
   *
   * Carried because the client's own runtime target id is the id it filed the
   * pairing under, which is not the namespace the Host writes host-state
   * channels to. Anything addressing host-state — the sync installer and the
   * outbound intent queue alike — must read the scope from here rather than
   * from the local runtime-target context, or it addresses a namespace the
   * Host has never written to. Absent for a V1 manifest and for any Host too
   * old to declare one.
   */
  hostStateScope?: { accountId: string; runtimeTargetId: string }
  /** The Host is the caller's own person brain; see the manifest field. */
  personPartition?: true
  /** The agents this member may start; see the manifest field. */
  personAgents?: PersonAgentsManifest
}

export interface RuntimeSnapshot {
  target: RuntimeTarget | null
  vaultState: VaultState
  connectionState: RuntimeConnectionState
  host?: HostRuntimeSnapshot
}

/**
 * Whether the paired host advertises `operation` right now: a compatible
 * companion host whose manifest lists it. Cached reads do not count; a surface
 * gated on this is only worth offering when the host can act on it. The
 * settings nav (`NavItem.hostOperation`) and the phone's Me tab
 * (`MeEntry.hostOperation`) ask this one question.
 */
export function hostAdvertisesOperation(snapshot: RuntimeSnapshot, operation: string): boolean {
  return (
    snapshot.target?.kind === "companion" &&
    snapshot.host?.compatible === true &&
    snapshot.host.operations.includes(operation)
  )
}

/**
 * Whether the paired Host has said this device holds no Host capability at
 * all: its manifest lists the device's grants and the list is empty.
 *
 * That is what a restricted device is (ADR-0245): it holds zero Host-level
 * capabilities and reaches only the workspaces its owner granted it, through
 * the workspace file commands. It cannot open the Host's event stream (the
 * socket ticket needs `host.observe`) or read any host-state, so boot skips
 * both, and every surface that needs the Host is unusable on it. A Host that
 * did not list the grants (absent: unknown) never reads as this.
 */
export function hostGrantsNothing(snapshot: RuntimeSnapshot): boolean {
  return snapshot.target?.kind === "companion" && hostSnapshotGrantsNothing(snapshot.host)
}

/**
 * {@link hostGrantsNothing} for the host half alone, which is what a boot
 * holds right after the manifest: a compatible Host that listed the device's
 * grants, and listed none.
 */
export function hostSnapshotGrantsNothing(host: HostRuntimeSnapshot | undefined): boolean {
  return host?.compatible === true && Array.isArray(host.grants) && host.grants.length === 0
}

/** The RPC plane's health, as the companion transport reports it. */
export type HostRpcHealth = "unknown" | "ready" | "unavailable" | "unauthenticated" | "incompatible"

/**
 * The connection state of a paired device that holds no Host capability
 * ({@link hostGrantsNothing}), read off the RPC plane alone.
 *
 * Such a device never holds the event stream, so it cannot wait for one the
 * way a granted device goes online. It boots once the manifest answered, which
 * is an RPC call: `unknown` there only means no other call has been seen yet.
 * A refused credential or a Host on another contract is final, and an
 * unreachable Host is retried by the device's next call, never by a loop.
 */
export function grantScopedConnectionState(rpc: HostRpcHealth): RuntimeConnectionState {
  if (rpc === "unauthenticated" || rpc === "incompatible") return "offline"
  if (rpc === "unavailable") return "connecting"
  return "online"
}

export type OperationAvailabilityState =
  | "available"
  | "read-only"
  | "queued"
  | "offline"
  | "requires-unlock"
  | "requires-pairing"
  | "requires-grant"
  | "incompatible"
  | "unsupported"

/** `desktop.chatRuntime.states.*` key for an availability state. */
export function runtimeAvailabilityMessageKey(state: OperationAvailabilityState): string {
  return state.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase())
}

export type OperationAvailabilityReason =
  | "local-executor"
  | "local-host"
  | "requires-companion"
  | "legacy-readonly"
  | "vault-locked"
  | "companion-not-paired"
  | "host-protocol"
  | "host-manifest-missing"
  | "operation-unavailable"
  | "missing-grant"
  | "no-host-grants"
  | "offline-cache"
  | "offline-queue"
  | "connection-offline"
  | "service-only"
  | "host-admin-only"
  | "unknown-command"

export interface OperationAvailability {
  state: OperationAvailabilityState
  reason: OperationAvailabilityReason
  requiredGrant?: string
}

export interface ResolveOperationAvailabilityInput {
  snapshot: RuntimeSnapshot
  command: string
  /** A real in-browser/mobile executor exists for this operation. */
  localExecutorAvailable?: boolean
  /** The surface can still render useful cached/local data without mutation. */
  readOnlyFallback?: boolean
  /** Product policy explicitly permits replay after reconnect. */
  offlineQueueAllowed?: boolean
}

/**
 * Resolve one operation without platform-name shortcuts.
 *
 * Command risk, approval, idempotency and transportability come from the
 * shared command manifest. Surfaces provide only facts the manifest cannot
 * know: whether a local executor exists, whether cached read-only rendering is
 * useful, and whether product policy permits offline replay.
 */
export function resolveOperationAvailability(
  input: ResolveOperationAvailabilityInput
): OperationAvailability {
  const descriptor = getCommandDescriptor(input.command)
  if (!descriptor) return { state: "unsupported", reason: "unknown-command" }
  if (descriptor.target === "service") {
    return { state: "unsupported", reason: "service-only" }
  }
  if (descriptor.target === "host-admin") {
    return { state: "unsupported", reason: "host-admin-only" }
  }

  const { target } = input.snapshot

  // Tauri/headless are native execution hosts, represented by no client target.
  if (!target) return { state: "available", reason: "local-host" }

  if (target.kind === "legacy-readonly") {
    return input.readOnlyFallback
      ? { state: "read-only", reason: "legacy-readonly" }
      : { state: "unsupported", reason: "legacy-readonly" }
  }

  if (target.kind === "standalone") {
    return input.localExecutorAvailable
      ? { state: "available", reason: "local-executor" }
      : { state: "unsupported", reason: "requires-companion" }
  }

  if (input.snapshot.vaultState === "locked") {
    return { state: "requires-unlock", reason: "vault-locked" }
  }
  if (input.snapshot.vaultState === "unavailable") {
    return { state: "requires-pairing", reason: "companion-not-paired" }
  }

  const host = input.snapshot.host
  if (!host) {
    return input.snapshot.connectionState === "online"
      ? { state: "incompatible", reason: "host-manifest-missing" }
      : { state: "offline", reason: "connection-offline" }
  }
  if (!host.compatible) return { state: "incompatible", reason: "host-protocol" }
  if (!host.operations.includes(input.command)) {
    return input.readOnlyFallback
      ? { state: "read-only", reason: "operation-unavailable" }
      : { state: "unsupported", reason: "operation-unavailable" }
  }
  if (deviceGrantAnswer(host.grants, descriptor.capability) === "lacks") {
    return {
      state: "requires-grant",
      reason: "missing-grant",
      requiredGrant: descriptor.capability,
    }
  }

  if (input.snapshot.connectionState !== "online") {
    if (descriptor.operation === "read" && input.readOnlyFallback) {
      return { state: "read-only", reason: "offline-cache" }
    }
    if (input.offlineQueueAllowed && isSafelyQueueable(descriptor)) {
      return { state: "queued", reason: "offline-queue" }
    }
    return { state: "offline", reason: "connection-offline" }
  }

  return { state: "available", reason: "local-host" }
}

/**
 * What a paired client should do about a Host read that needs `capability`:
 * `ask`, `wait` for the Host's manifest, or not ask because the Host `lacks`
 * it for this device.
 *
 * A client paired to a Host learns its device grants from the manifest it
 * negotiates at boot, and until that lands its grants are unknown. A surface
 * that read "unknown" as "ask" sent its read at once and the Host refused it
 * (`missing_capability`, final) a moment before the manifest said the same.
 * So a companion target with no manifest yet waits. One whose manifest does
 * not say (no grant list, or incompatible) still asks, and the Host's answer
 * decides. A native host (no target) and a standalone client have no manifest
 * to wait for, so without one they ask.
 */
export type HostGrantGate = "ask" | "wait" | "lacks"

export function hostGrantGate(snapshot: RuntimeSnapshot, capability: string): HostGrantGate {
  const host = snapshot.host
  if (!host) return snapshot.target?.kind === "companion" ? "wait" : "ask"
  if (!host.compatible) return "ask"
  return deviceLacksCapability(host.grants, capability) ? "lacks" : "ask"
}

function isSafelyQueueable(
  descriptor: NonNullable<ReturnType<typeof getCommandDescriptor>>
): boolean {
  return (
    descriptor.operation !== "read" &&
    descriptor.risk === "low" &&
    descriptor.approval === "none" &&
    descriptor.idempotency === "required" &&
    descriptor.transports.some(
      (transport) => transport === "http" || transport === "websocket" || transport === "webrtc"
    )
  )
}

/**
 * {@link resolveOperationAvailability}, plus the precondition a *user-triggered
 * mutation* carries: an `approval: "interactive"` command reaching a companion
 * host must present an admin lease, and a lease can only be minted by a device
 * that can call `host_admin_lease_issue` and holds `host.admin`.
 *
 * Without this second question a surface reports "available", issues the call,
 * and the host answers `interactive_approval_required`. That is a refusal the
 * user cannot act on, because nothing named the missing grant.
 * `requires-grant` with `requiredGrant: "host.admin"` is the answer they can
 * act on.
 *
 * Extracted from `lib/git/commands.ts`, which held the only copy, so the git
 * plane and the task-workspace plane cannot drift into two different answers
 * about the same lease.
 */
export function resolveUserActionAvailability(
  snapshot: RuntimeSnapshot,
  command: string
): OperationAvailability {
  const availability = resolveOperationAvailability({ snapshot, command })
  if (availability.state !== "available") return availability
  const descriptor = getCommandDescriptor(command)
  if (
    snapshot.target?.kind === "companion" &&
    descriptor?.approval === "interactive" &&
    (!snapshot.host?.operations.includes("host_admin_lease_issue") ||
      deviceGrantAnswer(snapshot.host.grants, "host.admin") === "lacks")
  ) {
    return {
      state: "requires-grant",
      reason: "missing-grant",
      requiredGrant: "host.admin",
    }
  }
  return availability
}
