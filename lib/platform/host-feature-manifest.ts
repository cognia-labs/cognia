import { getDocumentAcceptExtensions } from "@cognia/document/support-matrix"
import {
  HOST_STATE_ENQUEUE_AFTER_TURN_OPERATION,
  HOST_STATE_MESSAGE_BRANCH_OPERATION,
  HOST_STATE_SESSION_EXECUTION_SEED_OPERATION,
  HOST_STATE_TURN_FENCE_OPERATION,
} from "@cognia/agent-config-types/host-state"
import { APP_VERSION } from "@/lib/app-version"
import {
  COMPOSER_MAX_ATTACHMENTS,
  COMPOSER_MAX_ATTACHMENT_BYTES,
} from "@/lib/chat/attachments/prepare"
import { FILES_REMOTE_COMMAND_NAMES } from "@/lib/files-library/remote/commands"
import { GLANCE_REMOTE_COMMAND_NAMES } from "@/lib/glance/remote/commands"
import { getExecutionCommandNames } from "@/lib/tauri/command-descriptors"
import type { Platform } from "./detect"

/** One allowed agent as a member sees it (P6g). */
export interface PersonAgentOption {
  runtimeId: string
  /** Whether an org credential covers the agent's model family. */
  available: boolean
  /** Provider ids whose org credential can run this agent. */
  providers: string[]
}

/** See `HostFeatureManifestV2.personAgents`. */
export interface PersonAgentsManifest {
  allowedAgents: PersonAgentOption[]
  defaultAgent: string | null
  /** `none`: this Host cannot run member agents at all. */
  execution: "sandboxed" | "none"
  /**
   * Per provider, the model ids its deployment serves: every provider in
   * `allowedAgents`, then every other provider the org holds a key for, which
   * tool-less chat can run on. A provider absent here serves nothing.
   */
  models: Record<string, string[]>
  /**
   * Per provider, the display name its deployment gives a served model,
   * keyed by model id. Only names that differ from the id; a model absent
   * here is shown by its id. Absent when the deployment names none.
   */
  modelNames?: Record<string, Record<string, string>>
  /** The member's own UTC month; `monthlyTokens: null` means no cap. */
  usage: {
    month: string
    spentTokens: number
    reservedTokens: number
    monthlyTokens: number | null
  } | null
}

/** The longest model name a Host hands a device (`person_execution.rs`). */
export const MAX_PERSON_MODEL_NAME_LENGTH = 200

function isModelNames(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  return Object.values(value).every(
    (names) =>
      !!names &&
      typeof names === "object" &&
      !Array.isArray(names) &&
      Object.values(names).every(
        (name) =>
          typeof name === "string" && name.length > 0 && name.length <= MAX_PERSON_MODEL_NAME_LENGTH
      )
  )
}

function isTokenCount(value: unknown): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}

/** Strict: a malformed declaration fails the manifest like any other field. */
export function isPersonAgentsManifest(value: unknown): value is PersonAgentsManifest {
  if (!value || typeof value !== "object") return false
  const candidate = value as Record<string, unknown>
  const strings = (list: unknown) =>
    Array.isArray(list) && list.every((item) => typeof item === "string" && item.length > 0)
  const usage = candidate.usage as Record<string, unknown> | null | undefined
  return (
    Array.isArray(candidate.allowedAgents) &&
    candidate.allowedAgents.every((agent) => {
      const entry = agent as Record<string, unknown> | null
      return (
        !!entry &&
        typeof entry.runtimeId === "string" &&
        entry.runtimeId.length > 0 &&
        typeof entry.available === "boolean" &&
        strings(entry.providers)
      )
    }) &&
    (candidate.defaultAgent === null || typeof candidate.defaultAgent === "string") &&
    (candidate.execution === "sandboxed" || candidate.execution === "none") &&
    !!candidate.models &&
    typeof candidate.models === "object" &&
    !Array.isArray(candidate.models) &&
    Object.values(candidate.models).every(strings) &&
    (candidate.modelNames === undefined || isModelNames(candidate.modelNames)) &&
    (usage === null ||
      (!!usage &&
        typeof usage === "object" &&
        typeof usage.month === "string" &&
        isTokenCount(usage.spentTokens) &&
        isTokenCount(usage.reservedTokens) &&
        (usage.monthlyTokens === null || isTokenCount(usage.monthlyTokens))))
  )
}
export const HOST_FEATURE_MANIFEST_SCHEMA_VERSION = 2 as const
export const DEFAULT_COMPANION_DEVICE_GRANTS = ["host.observe"] as const
export const HOST_PROTOCOL_MIN_VERSION = 1
export const HOST_PROTOCOL_MAX_VERSION = 2

export const HOST_FEATURE_IDS = [
  "claude.host-tools",
  "claude.tool-less-chat",
  "claude.controller-tool-proxy",
  "skills.catalog",
  "skills.session-attach",
  "skills.atomic-install",
  "external-bridge.lifecycle",
  "external-bridge.managed-relay",
  "external-bridge.direct-tls",
  "automation.hitl",
  "secrets.store",
  "browser.remote",
  "ocr.server",
  "notifications.remote",
  "workspace.files",
  // The managed working copy a chat turn runs in. Its absence is what a client
  // reads as "this host cannot hold a working copy for me", which is the honest
  // answer for a host too old to have the plane, and was the WRONG answer for
  // every host that has always had it.
  "workspace.task-workspace",
  "source-control.git",
  "twin.runtime",
  "session.state-sync",
  "session.remote-control",
  "session.attachment-upload",
  "session.thread-handoff",
  // Team rooms run on this host (ADR-0177). A companion that sees it may hand
  // a room turn over with `room_send` and only project the member events;
  // without it the room is read-only from that device.
  "room.host-run",
  "connectors.inbox-relay",
  // The Bot control plane's relayed writes: arm a trigger, run one now, replay
  // a dead letter. Advertised by a host that runs a delivery runner. The
  // installation lifecycle has no operation here on purpose.
  "bots.control",
  "bots.automation",
  // Receiving always-on work moved from another device (ADR-0224): a whole
  // connector instance, a Bot installation in one operation, scheduled tasks
  // with their provenance. Its absence is what a migration preflight reads as
  // "this host is too old to receive it", rather than finding out halfway.
  "always-on.migration",
  // Secrets a paired owner device seals on this host for unattended work
  // (ADR-0224 A6): provider keys and git tokens, listed by name only. Its
  // absence is what the device page reads as "update the host first".
  "always-on.secrets",
  "discovery.sources",
  // Installing and removing a plugin for a paired device (ADR-0258 §4). Its
  // presence says the device can ask with an admin lease; an older Host
  // demanded a signed policy no client can present.
  "plugins.packages",
  // The Host's plugin tools and skills in a chat started on a paired device
  // (ADR-0258 §5). Its presence also says the Host runs such a tool itself when
  // a turn names it; an older Host would hand the call back to the device.
  "plugins.agent",
  // A copy of the workspace an item moving here is bound to (ADR-0224 A11),
  // so this host can clone its repository. Its absence leaves such an item
  // blocked on the missing workspace, as before.
  "always-on.code-supply",
  // The Host owns its workspaces' environments and takes edits to one of them
  // (ADR-0281). An older Host took a device's whole set with `project_mutate`.
  "project.environments",
  "workflow.execution",
  // Host-owned external-agent configurations. Its presence is what tells a
  // browser that this host can BE the authority for an external agent — that
  // it holds the head/revision store, not just a process it was handed a
  // config blob for. A client that cannot see this feature must not offer
  // remote external agents at all; falling back to sending a whole config per
  // turn is exactly the arrangement the store exists to replace.
  "external-agent.host-configs",
  // The process plane itself: can this host START an external agent process
  // for a client that has none? Separate from the store above because they are
  // genuinely separable — a host can own the configurations while the client
  // spawns locally (that is the desktop), and a browser can only ever be the
  // second kind of caller. Its absence is what tells a companion that stdio is
  // out of reach here, instead of the client guessing from `isTauri()` and
  // telling every browser user to install the desktop app.
  "external-agent.process-plane",
  "external-agent.sandbox-tools",
  // Pro IDE (ADR-0088). Its presence is what tells a companion that this host
  // can run a workbench at all, which nothing could discover before: the five
  // lifecycle commands were reachable over the wire while the manifest said
  // nothing about them, so a client had to call and see. Declared only after
  // the agent-drive verbs became `target: "execution"`, per the rule at the
  // bottom of this file: transport, authorization and dispatch first, feature
  // second.
  "pro-ide",
  // Runtime environments (ADR-0182). Its presence says this host HAS the
  // catalog, approval and driver arms — not that the sandbox pool is on. The
  // two are separate facts on purpose: the arms ship with the host, the pool
  // is a deployment switch, and a client that conflated them would hide the
  // settings page that is supposed to explain how to turn the pool on.
  // `environment_driver_status` is the switch; it answers `sandbox_pool_disabled`
  // while the pool is off, which is what the UI labels the surface inert
  // from.
  "environment.catalog",
  // Router + Fusion for companions (ADR-0188 D25/D36). Its presence says this
  // host carries the `execution_run_*` and `claude_call_reserve_respond` arms;
  // whether it runs them right now is each operation's health, which follows
  // the host's `companion` switch. The mobile composer offers Cascade and
  // Panel only while `execution_run_create` is healthy.
  "router-fusion.companion",
  // The remote pet page (ADR-0219 as amended by ADR-0273 §12). Its presence
  // says this host runs the desktop pet and answers `pet_get` and
  // `pet_dnd_set`; a phone without it shows the pairing remedy instead of
  // offering a page that would come back `headless-host` or `unknown command`.
  "pet.remote",
  // A paired device's Files page (ADR-0223 §9). Its presence says this host
  // answers the `files_library_*` arms over its own library; without it the
  // `files` surface stays closed on a paired client rather than opening onto
  // `headless_host` or `unknown command`.
  "files.library-remote",
  // Glance on a paired phone (ADR-0225 §7). Its presence says this desktop
  // leases its glance snapshot to phones, pushes it on `glance://update` and
  // answers the `glance_*` arms; without it a phone builds glance from its own
  // synced rows and shows the host modules as unavailable rather than calling
  // into `headless_host` or `unknown command`.
  "glance.remote",
  // Source Control on a paired device offers to go on at this computer. Its
  // presence says there is a desktop window that asks the person there.
  "source-control.handoff",
] as const

export type HostFeatureId = (typeof HOST_FEATURE_IDS)[number]

export const SUPPORTED_HOST_FEATURE_VERSIONS: Readonly<Record<HostFeatureId, readonly number[]>> =
  Object.freeze(
    Object.fromEntries(HOST_FEATURE_IDS.map((feature) => [feature, Object.freeze([1])])) as Record<
      HostFeatureId,
      readonly number[]
    >
  )

export interface HostFeatureDescriptor {
  version: number
  operations: string[]
}

export interface HostFeatureLimits {
  rpcJsonBodyBytes: number
  skillMaxResources: number
  skillMaxResourceBytes: number
  skillUploadChunkBytes: number
  mcpRequestBodyBytes: number
  /** Ceiling for one attachment. */
  attachmentMaxBytes?: number
  /** How many attachments one message may carry. */
  attachmentMaxPerMessage?: number
  /**
   * What the Host will accept, in `<input accept>` form (`image/*` plus the
   * document extensions `lib/document` can extract).
   *
   * Published rather than assumed so a mobile plus-menu can hide the entries
   * this Host cannot take — a camera button that stages a HEIC the Host refuses
   * is worse than no camera button, because the refusal arrives after the user
   * has already chosen the photo.
   */
  attachmentAcceptTypes?: string[]
  maxConcurrentProxyCalls: number
  maxHostStateSnapshotBytes?: number
  maxHostStateActionBatch?: number
  maxPendingHostStateActions?: number
  hostStateReplayRetentionMs?: number
}

interface HostFeatureManifestBase {
  hostBuildId: string
  platform: Platform
  generatedAt: number
  features: Partial<Record<HostFeatureId, HostFeatureDescriptor>>
  limits: HostFeatureLimits
}

export interface HostFeatureManifestV1 extends HostFeatureManifestBase {
  schemaVersion: 1
}

export interface HostRuntimeOperationDescriptor {
  name: string
  feature: HostFeatureId
  featureVersion: number
  healthy: boolean
  reason?: string
}

export type HostOperationHealth = boolean | { healthy: boolean; reason?: string }

export interface HostFeatureManifestV2 extends HostFeatureManifestBase {
  schemaVersion: 2
  hostIdentity: {
    id: string
    kind: "desktop" | "cloud"
  }
  /**
   * The scope the Host's own host-state actually lives under.
   *
   * `hostIdentity.id` is the id the *device* asserted and the Host echoed
   * back — it names the pairing, not the state. The Host stores every
   * host-state channel under its own active runtime target
   * (`cognia://target/<runtimeTargetId>/sessions/...`), which on a Host
   * serving other devices is its local runtime (`local-host`), never the
   * `hostId` the client files it under in its own registry. A client that
   * addresses host-state by its own id is asking for a namespace the Host
   * has never written to, and every `host_state_*` call is refused with
   * `host_state_scope_mismatch`.
   *
   * Optional because a Host older than this field cannot declare it; a
   * client that sees no declaration keeps its previous behaviour.
   */
  hostStateScope?: {
    accountId: string
    runtimeTargetId: string
  }
  /**
   * Present (and only ever `true`) when this manifest is served by the
   * caller's own person brain on a multi-tenant Host (plan §9a, P5d). Its
   * HostState submits need no Host admin lease: they change only the
   * caller's own data, and the Host exempts them from interactive approval.
   */
  personPartition?: true
  /**
   * P6g, person partitions only: the agents this member may start, which
   * models the org serves them with, and the member's own month. Built by the
   * member's person brain from the Host's `person_agent_policy_get`, the same
   * facts it resolves turns from, so a device never offers what a turn would
   * refuse. Absent when the brain could not read the policy.
   */
  personAgents?: PersonAgentsManifest
  protocol: {
    min: number
    max: number
  }
  transportCapabilities?: {
    /** Server emits `stream_ready` after replay and before live events. */
    eventStreamReady: 1
  }
  operations: HostRuntimeOperationDescriptor[]
  /**
   * The caller device's capabilities, as the Host's own authorization reads
   * them. Absent when the Host could not read them: unknown, and the Host's
   * refusal decides. Empty: the device holds none (ADR-0253 D05).
   */
  deviceGrants?: string[]
}

export type HostFeatureManifest = HostFeatureManifestV1 | HostFeatureManifestV2

/**
 * Whether a manifest came from a person brain on a multi-tenant Host: the
 * caller's own partition (P5d). The manifest-level half of ADR-0253 D04; the
 * runtime snapshot asks it through `isMemberOnPartition`.
 */
export function manifestIsPersonPartition(
  manifest: HostFeatureManifest | null | undefined
): manifest is HostFeatureManifestV2 & { personPartition: true } {
  return manifest?.schemaVersion === 2 && manifest.personPartition === true
}

const DEFAULT_LIMITS: HostFeatureLimits = Object.freeze({
  rpcJsonBodyBytes: 64 * 1024,
  skillMaxResources: 50,
  skillMaxResourceBytes: 2 * 1024 * 1024,
  skillUploadChunkBytes: 32 * 1024,
  mcpRequestBodyBytes: 1024 * 1024,
  maxConcurrentProxyCalls: 32,
  maxHostStateSnapshotBytes: 512 * 1024,
  maxHostStateActionBatch: 50,
  maxPendingHostStateActions: 1000,
  hostStateReplayRetentionMs: 24 * 60 * 60 * 1000,
  attachmentMaxBytes: COMPOSER_MAX_ATTACHMENT_BYTES,
  attachmentMaxPerMessage: COMPOSER_MAX_ATTACHMENTS,
  attachmentAcceptTypes: ["image/*", ...getDocumentAcceptExtensions("chat")],
})

/**
 * ADR-0131 cross-shell inbox relay. A thin client (mobile / web companion /
 * desktop driving this host) that sees this feature may relay Inbox writes
 * through the four RPCs, expects the two realtime channels, and can mirror
 * the two extra companion-sync tables. Absence = pre-relay host: the client
 * shows `StateCard.RequiresHost` / disables Send instead of dead-lettering
 * queue rows. Advertised by every connector host (tauri + headless) because
 * the arms carry no host gate — `lib/companion/desktop-write-source.ts` runs
 * the same `lib/connectors/inbox-writes/local.ts` code on both.
 */
export const INBOX_RELAY_HOST_OPERATIONS = Object.freeze([
  "connector_inbound_recovery_get",
  "connector_inbound_recovery_resolve",
  "connector_history_get",
  "connector_history_load",
  "connector_unfinished_resolve",
  "connector_enqueue_outbound",
  "connector_approve_draft",
  "connector_reject_draft",
  "conversation_overrides_update",
  "event:sync://invalidate",
  "event:connector://message-added",
  "sync:connectorDrafts",
  "sync:outboundQueue",
] as const)

/**
 * The Bot control operations a Host would implement for a companion.
 *
 * A Host that runs a delivery runner advertises these as `bots.control`, and
 * `resolveBotWriteAvailability` answers from the manifest a host actually
 * sent rather than from this list. Lifecycle mutations and console reads use
 * the same host authority; configuration and credential handles are never
 * accepted from a companion database mirror.
 */
export const BOT_CONTROL_HOST_OPERATIONS = Object.freeze([
  "bot_installation_mutate",
  "bot_console_read",
  "bot_trigger_set_armed",
  "bot_run_manual",
  "bot_delivery_replay",
] as const)

/**
 * What a host must accept to receive always-on work from another device of
 * the account (ADR-0224 migration). Version 1 is the shape the desktop's
 * preflight checks for: `bot_installation_mutate` taking a whole installation
 * in its install operation, `scheduled_task_import` recording provenance and
 * refusing what this host cannot run, and `adapter_instance_mutate`.
 */
export const ALWAYS_ON_MIGRATION_HOST_OPERATIONS = Object.freeze([
  "scheduled_task_import",
  "bot_installation_mutate",
  "adapter_instance_mutate",
] as const)

/**
 * Code supply (ADR-0224 A11): a copy of the workspace an item is bound to, so
 * the host can clone its repository. Listed apart because a host from before
 * it can still take work that names no workspace.
 */
export const CODE_SUPPLY_HOST_OPERATIONS = Object.freeze(["project_mutate"] as const)

/**
 * Whether work can take its workspace along to this host: it says which
 * workspaces and environments it already has, and makes the ones it lacks.
 */
export function hostTakesWorkspaces(manifest: Parameters<typeof supportsHostFeatureOperation>[0]) {
  return (
    CODE_SUPPLY_HOST_OPERATIONS.every((operation) =>
      supportsHostFeatureOperation(manifest, "always-on.code-supply", operation)
    ) && supportsHostFeatureOperation(manifest, "project.environments", "project_environment_list")
  )
}

/**
 * The same feature's hand-over of a working copy (ADR-0224 A11b): what the
 * host accepts, a chunked upload, and the apply that turns it into a checkout
 * a continued conversation works in. Listed apart because only a conversation
 * continued on the host needs them.
 */
export const CODE_SNAPSHOT_HOST_OPERATIONS = Object.freeze([
  "code_snapshot_limits_get",
  "code_snapshot_upload_open",
  "code_snapshot_upload_write_chunk",
  "code_snapshot_upload_commit",
  "code_snapshot_upload_cancel",
  "code_snapshot_apply",
] as const)

/**
 * The same feature's return of that work (ADR-0224 A11c): the export of a
 * handed-over checkout (pushed as a branch, or staged as a bundle or tar), and
 * the chunked read of what was staged.
 */
export const CODE_RESULT_HOST_OPERATIONS = Object.freeze([
  "code_checkout_export",
  "code_result_read_chunk",
  "code_result_discard",
] as const)

/**
 * The same feature's plugin transfer: a cogpack uploaded in chunks and
 * installed under the host's own signature and policy checks. Listed apart
 * because only an item whose plugins the host lacks needs it.
 */
export const ALWAYS_ON_PLUGIN_TRANSFER_HOST_OPERATIONS = Object.freeze([
  "plugin_cogpack_upload_open",
  "plugin_cogpack_upload_write",
  "plugin_cogpack_upload_abort",
  "plugin_cogpack_transfer_install",
] as const)

/**
 * What a paired device may ask of this host's plugin packages. An update is
 * an install of the newer commit; a rollback has no remote form, because
 * nothing lists the backups a device could choose from. The trust commands
 * read and change whether this host runs a plugin's unsandboxed code.
 */
export const PLUGIN_PACKAGE_HOST_OPERATIONS = Object.freeze([
  "plugin_install_from_github",
  "plugin_uninstall",
  "plugin_frontend_trust_get",
  "plugin_frontend_trust_set",
] as const)

/**
 * Secrets a paired owner device keeps on this host (ADR-0224 A6). The list is
 * names only; the writes are `approval: interactive`.
 */
export const ALWAYS_ON_SECRETS_HOST_OPERATIONS = Object.freeze([
  "host_secret_list",
  "host_provider_credential_set",
  "host_provider_credential_delete",
  "host_git_credential_set",
  "host_git_credential_delete",
] as const)

/**
 * The companion's Router + Fusion operations (ADR-0188, WP-C). Declared by
 * every host that installs the arms (both hosts run
 * `lib/companion/desktop-write-source.ts`); their health carries the host's
 * `companion` switch, so a phone never offers a run the host would refuse.
 */
export const ROUTER_FUSION_COMPANION_HOST_OPERATIONS = Object.freeze([
  "execution_run_create",
  "execution_run_resume",
  "execution_run_get",
  "execution_run_events",
  "claude_call_reserve_respond",
] as const)

/**
 * The runtime-environment arms (ADR-0182/0183).
 *
 * Named individually rather than derived from the `environment_` prefix
 * because three of them are `host-admin` target: a device that holds
 * `host.observe` can read the catalog and cannot write it, and a client has
 * to be able to tell which half it may offer without calling and seeing.
 */
export const ENVIRONMENT_CATALOG_HOST_OPERATIONS = Object.freeze([
  "environment_catalog_list",
  "environment_catalog_get",
  "environment_catalog_create",
  "environment_catalog_update",
  "environment_catalog_delete",
  "environment_declaration_read",
  "environment_spec_resolve_preview",
  "environment_approval_list",
  "environment_approval_get",
  "environment_approval_approve",
  "environment_approval_revoke",
  "environment_egress_grant_create",
  "environment_egress_grant_delete",
  "environment_probe_get",
  "environment_driver_status",
  "environment_image_inspect",
] as const)

/**
 * The remote pet page (ADR-0273 §12): the live snapshot read and do not
 * disturb. A paired device mirrors no pet table; everything it shows comes
 * from `pet_get`.
 */
export const PET_REMOTE_HOST_OPERATIONS = Object.freeze(["pet_get", "pet_dnd_set"] as const)

/**
 * A paired device's Files page (ADR-0223 §9): the reads, every management
 * write and the upload staging. The bytes travel over the existing
 * `session-media` binary resource, which needs no feature of its own.
 */
export const FILES_LIBRARY_REMOTE_HOST_OPERATIONS = Object.freeze([
  ...FILES_REMOTE_COMMAND_NAMES,
] as const)

/**
 * Glance on a paired phone (ADR-0225 §7): the lease, the re-read and the
 * quota switch. The snapshots themselves ride the `glance://update` event
 * channel, which a phone subscribes to while it holds a lease.
 */
export const GLANCE_REMOTE_HOST_OPERATIONS = Object.freeze([
  ...GLANCE_REMOTE_COMMAND_NAMES,
] as const)

/** Git operations implemented by the remote execution host (native watchers remain client-local). */
export const SOURCE_CONTROL_HOST_OPERATIONS = Object.freeze(getExecutionCommandNames("git_"))

/**
 * Managed working copies, implemented by the remote execution host.
 *
 * Derived from the manifest for the same reason the git list is: the arms are
 * host-neutral (`crate::task_workspace::service()`), so a hand-kept list would
 * drift the moment one was added. `target: "client"` drops
 * `task_workspace_watch` / `_stop_watch`, which are the caller's own
 * subscription and never travel.
 *
 * This feature had no descriptor at all, which is why it mattered: nothing
 * advertised the plane, `resolveOperationAvailability` answered
 * `operation-unavailable` for every command in it, and a companion refused its
 * own chat turn before the request left the device. The host had dispatched all
 * of them the whole time.
 */
export const TASK_WORKSPACE_HOST_OPERATIONS = Object.freeze(
  getExecutionCommandNames("task_workspace_")
)

/**
 * Build the manifest for operations that are already complete end to end.
 *
 * New features must be added only after their transport, authorization and
 * host dispatch paths ship together. Absence is the compatibility signal for
 * older or partially upgraded hosts.
 */
export function buildLocalHostFeatureManifest({
  hostBuildId = APP_VERSION,
  platform,
  hostId = `local-${platform}`,
  hostStateScope,
  personPartition,
  personChat = "none",
  personAgents,
  deviceGrants = [...DEFAULT_COMPANION_DEVICE_GRANTS],
  operationHealth = {},
}: {
  hostBuildId?: string
  platform: Platform
  hostId?: string
  hostStateScope?: { accountId: string; runtimeTargetId: string }
  personPartition?: true
  personChat?: "tool-less" | "none"
  /** Declared only alongside `personPartition`. */
  personAgents?: PersonAgentsManifest
  /** `null`: the caller's grants are unknown, and the manifest names none. */
  deviceGrants?: string[] | null
  operationHealth?: Readonly<Record<string, HostOperationHealth>>
}): HostFeatureManifestV2 {
  const features: HostFeatureManifestV2["features"] = {
    "claude.host-tools": {
      version: 1,
      operations: [
        // On a person partition the send and interrupt verbs belong to
        // `claude.tool-less-chat` instead, so each name is listed once.
        ...(personPartition ? [] : ["agent_send", "agent_interrupt"]),
        ...(personPartition ? [] : [HOST_TURN_ENVIRONMENT_SETUP_OPERATION]),
        "agent_compact",
        "agent_close_session",
        "agent_resolve_permission",
        "claude_restore",
        "claude_set_mode",
        "claude_sidecar_status",
      ],
    },
    "skills.catalog": {
      version: 1,
      operations: ["skills_catalog_get", "skills_load_registry", "skills_scan_native"],
    },
  }
  if (platform === "tauri") {
    features["automation.hitl"] = {
      version: 1,
      operations: ["automation_consent_pending", "automation_consent_respond"],
    }
    // Desktop only, and only now that the Rust bridge rows, the command
    // manifest, the TS arms and the sync readers all ship together (the rule
    // `bots.control` states below). The headless brain installs the same
    // desktop-write source but has no pet: it answers every arm
    // `headless-host`, so advertising the feature there would send a phone
    // into a refusal it could have known about from the manifest.
    features["pet.remote"] = {
      version: 1,
      operations: [...PET_REMOTE_HOST_OPERATIONS],
    }
    // Desktop only, for the same reason: the headless brain installs the arms
    // but holds no artifact store, canvas or Files library, and answers every
    // one `headless_host`.
    features["files.library-remote"] = {
      version: 1,
      operations: [...FILES_LIBRARY_REMOTE_HOST_OPERATIONS],
    }
    // Desktop only, for the same reason: glance is built by the main window's
    // publisher, and the headless brain has no main window, so it answers
    // every `glance_*` arm `headless_host`.
    features["glance.remote"] = {
      version: 1,
      operations: [...GLANCE_REMOTE_HOST_OPERATIONS],
    }
    // Desktop only, for the same reason: it is asked for in the main window.
    features["source-control.handoff"] = {
      version: 1,
      operations: ["source_control_handoff_offer"],
    }
  }
  if (platform === "tauri" || platform === "headless") {
    // Team rooms (ADR-0177). Both hosts install the `room_send` / `room_stop`
    // arms through `lib/companion/desktop-write-source.ts` and run the turn on
    // the process-wide `RoomRunner`; a companion shell never orchestrates. A
    // member's hand-off to a Squad is decided there too (ADR-0252 §4).
    features["room.host-run"] = {
      version: 1,
      operations: ["room_send", "room_stop", "room_squad_handoff_decide"],
    }
    // The renderer round-trips. A host that runs the sidecar asks whichever
    // client started the turn to execute the tools that live in a renderer
    // (plugin tools, artifacts, `web_fetch`, `ask_user`, `dispatch_agent`) and
    // waits for the answer, so the ability to proxy is a property of running
    // the sidecar at all, not of any one shell.
    //
    // Declared late, and this is why it was worth declaring rather than
    // deleting: `HOST_FEATURE_IDS` has carried the id since the round-trip
    // shipped, but no platform ever emitted a descriptor, so
    // `supportsHostFeatureOperation` answered false everywhere and the only
    // consumer refused every remote-context tool call it was handed. The id
    // existed, the signal did not.
    //
    // The operations are the round-trip EVENTS, because that is what a caller
    // holds when it has to decide whether to run one. Only the three whose
    // answer can actually get back are listed: `plugin_hook_exec` is left out
    // because `claude_plugin_hook_response` is still `target: "client"` with
    // `transports: ["internal"]`, so a paired client's answer would 404. Naming
    // it here would be the same mistake this comment is about.
    features["claude.controller-tool-proxy"] = {
      version: 1,
      operations: ["plugin_tool_exec", "tool_result_review", "protocol_adapter_exec"],
    }
    // The App-run handoff and the handed-over run's reads ride with it: a
    // serving Host places a Workflow App run only on a Host that can also
    // report and cancel it (ADR-0136 placement contract).
    features["workflow.execution"] = {
      version: 1,
      operations: [
        "workflow_placement_probe",
        "workflow_handoff_create",
        "workflow_app_handoff_create",
        "workflow_handoff_run_get",
        "workflow_handoff_run_cancel",
        "workflow_run_list",
        "workflow_cancel_run",
      ],
    }
    // The git arms carry no host gate; what used to keep this desktop-only was
    // the workspace registrar — the desktop resolves `workspaceId` through the
    // roots its renderer registers, while the headless host resolves it as a
    // directory under its policy-owned workspaces root (the same boundary as
    // `workspace.files`). Both hosts now answer every remote git operation.
    features["source-control.git"] = {
      version: 1,
      operations: [...SOURCE_CONTROL_HOST_OPERATIONS, "host_admin_lease_issue"],
    }
    features["session.state-sync"] = {
      version: 1,
      operations: [
        "host_state_snapshot",
        "host_state_submit",
        "host_state_status",
        "session_mark_read",
        "session_mark_unread",
        // The live band's snooze and "mark handled" (ADR-0270 §4).
        "session_set_attention",
        // A capability marker, not a command: `host_state_submit` accepts
        // `expectedTurnId` on steer, follow-up and stop. Advertised as an
        // operation rather than a feature version because clients compare
        // `session.state-sync` to version 1 exactly, and a bump would turn
        // HostState off on every one of them.
        HOST_STATE_TURN_FENCE_OPERATION,
        // Likewise: `message.enqueue` accepts `branch` (regenerate, edit).
        HOST_STATE_MESSAGE_BRANCH_OPERATION,
        // And: a `message.enqueue` sent mid-turn waits for that turn to end.
        HOST_STATE_ENQUEUE_AFTER_TURN_OPERATION,
        // And: `session.create.seed` accepts closed `execution` placement choices (F2).
        HOST_STATE_SESSION_EXECUTION_SEED_OPERATION,
        ...(personPartition ? [] : [HOST_STATE_AI_SDK_MINIMAL_OPERATION]),
      ],
    }
    // Advertised on both hosts that can actually spawn a process. The
    // operations are named individually rather than implied by the feature id
    // so a host that ships the store but not yet the reconcile command is
    // describable — `supportsHostFeatureOperation` is per-operation for
    // exactly this reason.
    features["external-agent.host-configs"] = {
      version: 1,
      operations: [
        "external_agent_config_list",
        "external_agent_config_get",
        "external_agent_config_create",
        "external_agent_config_update",
        "external_agent_config_model_roles",
        "external_agent_config_model_roles_v2",
        "external_agent_native_subagent_control",
        "external_agent_config_delete",
        "external_agent_config_duplicate",
        "external_agent_config_reconcile",
        // Admission is part of the same feature rather than its own: a host
        // that stores configurations but cannot admit a run against one is not
        // usefully different from a host that has neither, and splitting them
        // would let a client believe it had found a runnable target.
        "external_agent_admit_run",
        "external_agent_release_run",
        // The run plane itself. Named here so a client can gate on it: a host
        // that shipped the store before the run commands would otherwise
        // answer a turn with a raw "unknown command" instead of the structured
        // "this host is too old" every sibling operation gets.
        "external_agent_run_turn",
        "external_agent_session_query",
        "external_agent_session_mutate",
        "external_agent_cancel_run",
        "external_agent_resolve_decision",
        // Host-lane Cognia models (ADR-0090, 2026-10-02): the catalog read,
        // and a capability marker — not a command — saying that
        // `external_agent_run_turn` accepts `cogniaModel`. The run-turn request
        // schema is closed, so a client has to know before it sends the field;
        // an older Host lacks the marker and the client asks for an update
        // instead of collecting a 422.
        //
        // Both Hosts. The desktop answers from its renderer's provider
        // settings and vault and runs the task through
        // `prepareExternalAgentGatewayRoute`'s local branch. The headless
        // brain answers from `cognia-server`'s Provider Profile Store and
        // gateway snapshot, and its task route is
        // `agent_gateway_host_task_prepare`, which leases one of the server's
        // own providers without the credential ever leaving Rust.
        "external_agent_cognia_models",
        "external_agent_run_turn_cognia_model",
        // A capability marker: `external_agent_run_turn` accepts
        // `attachments`, refs to images staged through
        // `session.attachment-upload` (advertised beside it by both Hosts),
        // which the Host judges against its own agent and model.
        "external_agent_run_turn_attachments",
        // Both Hosts use the shared run service to retire the conversation's
        // retained session before executing a fresh turn.
        "external_agent_run_turn_reset_session",
        // A capability marker: `external_agent_run_turn` accepts `origin`
        // (ADR-0269 §4). The run service holds a person's turn as theirs, so
        // a sandbox it starts queues ahead of automation. Only a single-user
        // Host runs this service, and there any caller's word for its own
        // work is taken; a multi-user Host refuses the run plane itself.
        "external_agent_run_turn_origin",
        // A capability marker: `external_agent_run_turn` accepts `record`, and
        // a `steer` accepts `message`, so the Host keeps the turn in its own
        // copy of the conversation (ADR-0090).
        "external_agent_run_turn_record",
        // A capability marker: an active run publishes heartbeat frames on
        // `external-agent://session-event` (frame `seq` 0, which older
        // clients discard), so a client may treat their absence as lost
        // control instead of waiting forever for a terminal frame.
        "external_agent_run_heartbeat",
        // A capability marker: `external_agent_resolve_decision` accepts
        // structured `answers` (`Record<string, string[]>`), and the run
        // service registers non-blocking `async_questions` with a `requestId`
        // so both blocking and non-blocking Codex/OpenCode forms resolve over
        // the native RPC channel without leaking secrets into chat.
        "external_agent_resolve_decision_answers",
        // A capability marker: `external_agent_session_query` accepts
        // `{ operation: "runStatus", runId? }` so clients can recover active
        // runs, settled outcomes, and still-open pending decisions after
        // backgrounding, cold start, or lost control (F3, F8, F9).
        "external_agent_run_status_query",
      ],
    }
    // Starting the process. Named per operation like its neighbours: a host
    // that can spawn but whose status arm predates this is describable, and the
    // client gates the run on `spawn_external_agent` specifically.
    features["external-agent.sandbox-tools"] = {
      version: 1,
      operations: ["agent_tool_host_control"],
    }
    features["external-agent.process-plane"] = {
      version: 1,
      operations: [
        "spawn_external_agent",
        "send_to_external_agent",
        "kill_external_agent",
        "get_external_agent_status",
        // The Rust Host RPC is shared by desktop and cognia-server.
        "agent_tool_host_control",
        // A marker, not a command: the gateway lease (`agent_gateway_lease_prepare`
        // and the brain's service-only host-task lease) accepts a task model plan.
        EXTERNAL_AGENT_MODEL_PLAN_OPERATION,
        "agent_gateway_lease_prepare",
        "agent_gateway_lease_renew",
        "agent_gateway_lease_revoke",
        // Not a spawn, but the same plane: a host that cannot start an agent
        // has nothing useful to say about which agent binaries it has, and a
        // client that cannot see this operation must not render a detection
        // badge it has no way to fill in.
        //
        // Desktop only, because only the desktop answers it. The arm lives in
        // `crates/cognia-companion-rpc/src/rpc/native_tools.rs`. The headless
        // brain's dispatch (`cli/src/runtime/external/node-backend.ts`) has no
        // case for it and falls through to its unknown-command default, so
        // naming it here for a headless host would let a companion past this
        // very gate and straight into that error, which is the state the
        // per-operation list exists to prevent.
        ...(platform === "tauri" ? (["external_agent_detect_runtimes"] as const) : []),
        // Is the bundled Cognia Pi extension the one Cognia shipped? On both
        // hosts, because both answer it and both can run Pi. Pi ships no
        // permission prompts of its own, so a client that cannot get this
        // verdict must refuse the session rather than start one whose native
        // `edit`/`write`/`bash` tools nothing intercepts.
        "resolve_pi_extension",
        // Persisted Pi session headers on this Host, needed for listing and
        // validating `--session-id` resumes on both desktop and headless hosts.
        "list_pi_sessions",
      ],
    }
    // Lease-backed attach. Its presence is what tells a client that
    // `session_attach` understands `mode`, binds the attachment to a real
    // event-plane lease, and answers with the mode it granted plus the
    // `supportedActions` this caller may submit. Without it the client is
    // talking to a Host whose attach is an unbounded registration: it must
    // assume control (the old implicit behaviour) and cannot show why it was
    // refused, because nothing tells it.
    // The workbench lifecycle plus the agent-drive verbs, named individually
    // because a host can legitimately have one without the other: an older
    // build answers `codeserver_ensure` and refuses every `codeserver_agent_*`,
    // and a client that assumed the whole set from the feature id would show
    // an editor toolbar whose buttons do nothing.
    features["pro-ide"] = {
      version: 1,
      operations: [
        "codeserver_supported",
        "codeserver_ensure",
        "codeserver_status",
        "codeserver_stop",
        "codeserver_stop_all",
        "codeserver_open_file",
        "codeserver_agent_open",
        "codeserver_agent_apply_edit",
        "codeserver_agent_read_active",
        "codeserver_agent_save_all",
        "codeserver_agent_show_diff",
        "codeserver_agent_reveal",
        "codeserver_agent_run_in_terminal",
        "codeserver_agent_notify",
        "codeserver_agent_workspace_snapshot",
        "codeserver_read_user_settings",
        "codeserver_write_user_settings",
        "codeserver_read_runtime_args",
        "codeserver_write_runtime_args",
      ],
    }
    features["session.remote-control"] = {
      version: 1,
      operations: ["session_attach", "session_detach"],
    }
    // Chunked attachment upload. Its presence is what tells a client it may
    // stage a file at all: without it `message.enqueue` reaches a Host that
    // carries the refs into a prompt it cannot resolve, so the model is told
    // about a screenshot it never sees. The client shows the paperclip only
    // when this feature is advertised, and sizes its chunks from `limits`.
    features["session.attachment-upload"] = {
      version: 1,
      operations: [
        "session_attachment_upload_init",
        "session_attachment_upload_chunk",
        "session_attachment_upload_commit",
        "session_attachment_upload_abort",
      ],
    }
    features["session.thread-handoff"] = {
      version: 1,
      operations: [
        "thread_handoff_offer",
        "thread_handoff_preflight",
        "thread_handoff_accept",
        "thread_handoff_commit",
        "thread_handoff_abort",
        "thread_handoff_status",
      ],
    }
    features["twin.runtime"] = {
      version: 1,
      operations: ["twin_draft_review"],
    }
    features["connectors.inbox-relay"] = {
      version: 1,
      operations: [...INBOX_RELAY_HOST_OPERATIONS],
    }
    // The Bot control plane. Advertised only now that the Rust dispatch, the
    // command manifest and the TS arms all exist: this descriptor is what
    // `resolveBotWriteAvailability` reads to decide whether a paired device's
    // arm, run or replay may leave the device at all, so advertising it ahead
    // of the arms would have produced a control that enqueues into a Host that
    // answers `unknown command`.
    features["bots.automation"] = { version: 1, operations: ["bot_installation_mutate"] }
    features["bots.control"] = {
      version: 1,
      operations: [...BOT_CONTROL_HOST_OPERATIONS],
    }
    // Both hosts run the three arms through the same desktop-write source, so
    // either can receive moved work; which one should is the user's choice.
    features["always-on.migration"] = {
      version: 1,
      operations: [
        ...ALWAYS_ON_MIGRATION_HOST_OPERATIONS,
        ...ALWAYS_ON_PLUGIN_TRANSFER_HOST_OPERATIONS,
      ],
    }
    // A workspace an item is bound to, sent with it (ADR-0224 A11), and a
    // working copy a continued conversation hands over (A11b). The Rust arms
    // are the same on every host.
    features["always-on.code-supply"] = {
      version: 1,
      operations: [
        ...CODE_SUPPLY_HOST_OPERATIONS,
        ...CODE_SNAPSHOT_HOST_OPERATIONS,
        ...CODE_RESULT_HOST_OPERATIONS,
      ],
    }
    // Both hosts seal secrets in the same store, through the same Rust arms.
    features["always-on.secrets"] = {
      version: 1,
      operations: [...ALWAYS_ON_SECRETS_HOST_OPERATIONS],
    }
    // Both hosts own the environments of their workspaces (ADR-0281).
    features["project.environments"] = {
      version: 1,
      operations: [
        "project_environment_list",
        "project_environment_preview",
        "project_environment_save",
        "project_environment_delete",
      ],
    }
    // "Other tools" (ADR-0279): what a plugin reads from the tools of this
    // machine. Which plugins do that is in the answer, not here.
    features["discovery.sources"] = {
      version: 1,
      operations: ["discovery_read", "discovery_mutate", "mcp_sign_in"],
    }
    // Both hosts apply a device's request through `host-package-change.ts`
    // and `host-frontend-trust.ts`.
    features["plugins.packages"] = {
      version: 1,
      operations: [...PLUGIN_PACKAGE_HOST_OPERATIONS],
    }
    features["plugins.agent"] = {
      version: 1,
      operations: ["plugin_agent_catalog_get"],
    }
    // Runtime environments. Advertised by every host that carries the arms;
    // whether the pool is ON is `environment_driver_status`, and the arms say so
    // themselves with `sandbox_pool_disabled` rather than disappearing from
    // the manifest — a client needs to distinguish "this host is too old for
    // runtime environments" from "this deployment has not enabled them".
    features["environment.catalog"] = {
      version: 1,
      operations: [...ENVIRONMENT_CATALOG_HOST_OPERATIONS],
    }
    // Router + Fusion for companions. Declared with the arms; the operations'
    // health (from `operationHealth`, which the host fills from its companion
    // switch) is what says whether a run would be accepted right now.
    features["router-fusion.companion"] = {
      version: 1,
      operations: [...ROUTER_FUSION_COMPANION_HOST_OPERATIONS],
    }
    features["notifications.remote"] = {
      version: 1,
      operations: [
        "register_push_token",
        "revoke_push_token",
        "remote_notification_list",
        ...(platform === "headless" ? ["remote_notification_publish"] : []),
        ...(platform === "headless" ? ["event:notification://remote"] : []),
        ...(platform === "tauri" ? ["event:automation:consent-request"] : []),
        "event:workflow://approval-request",
        "event:workflow://approval-resolved",
        "event:workflow://human-input-request",
        "event:workflow://human-input-resolved",
        "event:workflow://step-execute",
        "event:ocr://download-progress",
      ],
    }
    // The managed working copy a chat turn runs in: acquire the bundle, open
    // the turn, record what the tools did, settle.
    //
    // Every one of these is `approval: "interactive"`, so the plane is only
    // usable alongside `host_admin_lease_issue`. That operation is NOT repeated
    // here: the flat `operations` list is a flatMap with no dedupe and the
    // parser rejects a duplicate name outright, so naming it twice would make
    // the whole manifest unparseable. `source-control.git` declares it, and the
    // two features are emitted by this same branch, so a host that advertises
    // one always advertises the other.
    features["workspace.task-workspace"] = {
      version: 1,
      operations: [...TASK_WORKSPACE_HOST_OPERATIONS],
    }
    features["workspace.files"] = {
      version: 1,
      operations: [
        "fs_search_workspace",
        "fs_search_content_workspace",
        "fs_read_workspace_file",
        "fs_read_workspace_file_chunk",
        "fs_read_workspace_file_versioned",
        "fs_write_workspace_file",
        "fs_list_workspace_dir",
        "fs_list_workspace_dir_page",
        "fs_stat_workspace_file",
        "fs_create_workspace_dir",
        "fs_delete_workspace_entry",
        "fs_trash_workspace_entry",
        "fs_restore_workspace_trash",
        "fs_rename_workspace_entry",
        "fs_copy_workspace_entry",
      ],
    }
  }
  if (platform === "headless") {
    features["secrets.store"] = {
      version: 1,
      operations: ["secret_store_get", "secret_store_set", "secret_store_delete"],
    }
    features["browser.remote"] = {
      version: 1,
      operations: [
        "browser_runtime_status",
        "browser_capability",
        "browser_session_ensure",
        "browser_session_get",
        "browser_session_close",
        "browser_profile_delete",
        "browser_navigate",
        "browser_snapshot",
        "browser_selection_for_ref",
        "browser_act",
        "browser_act_at",
        "browser_download_delete",
        "browser_download_save",
        "browser_press_key",
        "browser_scroll",
        "browser_evaluate",
        "browser_recording_control",
        "browser_recording_ref",
        "browser_read_console",
        "browser_read_network",
        "browser_back",
        "browser_forward",
        "browser_reload",
        "browser_stop",
        "browser_get_page",
        "browser_pages",
        "browser_switch_page",
        "browser_close_page",
        "browser_wait_for",
        "browser_wait_for_load",
        "browser_screenshot",
        "browser_set_files",
        "browser_downloads",
        "browser_set_zoom",
        "browser_find",
        "browser_find_clear",
      ],
    }
  }
  if (platform === "tauri" || platform === "headless") {
    features["ocr.server"] = {
      version: 1,
      operations: [
        "ocr_list_native_backends",
        "ocr_list_available_backends",
        "ocr_extract_native",
        "ocr_model_status",
        "ocr_download_model",
        "ocr_cancel_model_download",
      ],
    }
  }
  if (personPartition) {
    features["claude.tool-less-chat"] = {
      version: 1,
      operations: ["agent_send", "agent_interrupt"],
    }
  }
  const healthFor = (name: string): { healthy: boolean; reason?: string } => {
    if (personPartition && (name === "agent_send" || name === "agent_interrupt")) {
      return {
        healthy: personChat === "tool-less",
        reason: personChat === "tool-less" ? "tool-less" : "execution_isolation_unavailable",
      }
    }
    if (
      personPartition &&
      Object.entries(features).some(
        ([feature, descriptor]) =>
          (feature === "claude.host-tools" ||
            feature.startsWith("external-agent.") ||
            feature === "workflow.execution" ||
            feature === "router-fusion.companion") &&
          descriptor?.operations.includes(name)
      )
    )
      return { healthy: false, reason: "execution_isolation_unavailable" }

    const health = operationHealth[name]
    if (typeof health === "boolean") return { healthy: health }
    return health ?? { healthy: true }
  }
  return {
    schemaVersion: HOST_FEATURE_MANIFEST_SCHEMA_VERSION,
    hostBuildId,
    platform,
    generatedAt: Date.now(),
    hostIdentity: {
      id: hostId,
      kind: platform === "headless" ? "cloud" : "desktop",
    },
    ...(hostStateScope ? { hostStateScope } : {}),
    ...(personPartition ? { personPartition } : {}),
    ...(personPartition && personAgents ? { personAgents } : {}),
    protocol: {
      min: HOST_PROTOCOL_MIN_VERSION,
      max: HOST_PROTOCOL_MAX_VERSION,
    },
    transportCapabilities: {
      eventStreamReady: 1,
    },
    features,
    operations: [
      ...new Map(
        Object.entries(features)
          .flatMap(([feature, descriptor]) =>
            (descriptor?.operations ?? []).map((name) => {
              const health = healthFor(name)
              return {
                name,
                feature: feature as HostFeatureId,
                featureVersion: descriptor!.version,
                healthy: health.healthy,
                ...(health.reason ? { reason: health.reason } : {}),
              }
            })
          )
          .map((operation) => [operation.name, operation])
      ).values(),
    ],
    ...(deviceGrants === null ? {} : { deviceGrants: [...new Set(deviceGrants)] }),
    limits: { ...DEFAULT_LIMITS },
  }
}

/** Capability marker for session.runtime and thread handoff, never a command. */
export const HOST_STATE_AI_SDK_MINIMAL_OPERATION = "host_state_ai_sdk_minimal"

/**
 * Capability marker: this Host runs the setup of its own environment for an
 * `agent_send` that asks for it. An older Host would start the turn without the
 * setup, so a client asks only a Host that advertises this. Never a command.
 */
export const HOST_TURN_ENVIRONMENT_SETUP_OPERATION = "agent_send_environment_setup"

export const EXTERNAL_AGENT_MODEL_PLAN_OPERATION = "agent_gateway_task_model_plan"

export function supportsHostFeatureOperation(
  manifest: HostFeatureManifest | null | undefined,
  feature: HostFeatureId,
  operation?: string
): boolean {
  const descriptor = manifest?.features[feature]
  if (!descriptor) return false
  if (!SUPPORTED_HOST_FEATURE_VERSIONS[feature].includes(descriptor.version)) {
    return false
  }
  if (operation === undefined) return true
  if (!descriptor.operations.includes(operation)) return false
  if (manifest.schemaVersion === 1) return true
  return manifest.operations.some((candidate) => candidate.name === operation && candidate.healthy)
}

export function parseHostFeatureManifest(value: unknown): HostFeatureManifest | null {
  if (!value || typeof value !== "object") return null
  const candidate = value as Partial<HostFeatureManifest>
  if (
    (candidate.schemaVersion !== 1 &&
      candidate.schemaVersion !== HOST_FEATURE_MANIFEST_SCHEMA_VERSION) ||
    typeof candidate.hostBuildId !== "string" ||
    candidate.hostBuildId.length === 0 ||
    candidate.hostBuildId.length > 128 ||
    !["tauri", "mobile", "web", "headless"].includes(candidate.platform ?? "") ||
    typeof candidate.generatedAt !== "number" ||
    !Number.isFinite(candidate.generatedAt) ||
    candidate.generatedAt <= 0 ||
    !candidate.features ||
    typeof candidate.features !== "object" ||
    !candidate.limits ||
    typeof candidate.limits !== "object"
  ) {
    return null
  }

  const limits = candidate.limits as Partial<HostFeatureLimits>
  if (
    ![
      limits.rpcJsonBodyBytes,
      limits.skillMaxResources,
      limits.skillMaxResourceBytes,
      limits.skillUploadChunkBytes,
      limits.mcpRequestBodyBytes,
      limits.maxConcurrentProxyCalls,
    ].every((limit) => typeof limit === "number" && Number.isSafeInteger(limit) && limit > 0)
  ) {
    return null
  }
  if (
    [
      limits.maxHostStateSnapshotBytes,
      limits.maxHostStateActionBatch,
      limits.maxPendingHostStateActions,
      limits.hostStateReplayRetentionMs,
    ].some(
      (limit) =>
        limit !== undefined &&
        (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit <= 0)
    )
  ) {
    return null
  }

  for (const [feature, descriptor] of Object.entries(candidate.features)) {
    const operations =
      descriptor && typeof descriptor === "object" && Array.isArray(descriptor.operations)
        ? descriptor.operations
        : []
    if (
      !HOST_FEATURE_IDS.includes(feature as HostFeatureId) ||
      !descriptor ||
      typeof descriptor !== "object" ||
      !Number.isSafeInteger(descriptor.version) ||
      descriptor.version <= 0 ||
      operations.length === 0 ||
      !operations.every((operation) => typeof operation === "string" && operation.length > 0) ||
      new Set(operations).size !== operations.length
    ) {
      return null
    }
  }

  if (candidate.schemaVersion === HOST_FEATURE_MANIFEST_SCHEMA_VERSION) {
    const v2 = candidate as Partial<HostFeatureManifestV2>
    const protocolMin = v2.protocol?.min
    const protocolMax = v2.protocol?.max
    const transportCapabilities = v2.transportCapabilities
    if (
      !v2.hostIdentity ||
      typeof v2.hostIdentity.id !== "string" ||
      v2.hostIdentity.id.length === 0 ||
      !["desktop", "cloud"].includes(v2.hostIdentity.kind ?? "") ||
      (v2.hostStateScope !== undefined &&
        (!v2.hostStateScope ||
          typeof v2.hostStateScope !== "object" ||
          typeof v2.hostStateScope.accountId !== "string" ||
          v2.hostStateScope.accountId.length === 0 ||
          typeof v2.hostStateScope.runtimeTargetId !== "string" ||
          v2.hostStateScope.runtimeTargetId.length === 0)) ||
      (v2.personPartition !== undefined && v2.personPartition !== true) ||
      (v2.personAgents !== undefined &&
        (v2.personPartition !== true || !isPersonAgentsManifest(v2.personAgents))) ||
      typeof protocolMin !== "number" ||
      typeof protocolMax !== "number" ||
      !Number.isSafeInteger(protocolMin) ||
      !Number.isSafeInteger(protocolMax) ||
      protocolMin < 1 ||
      protocolMax < protocolMin ||
      (transportCapabilities !== undefined &&
        (!transportCapabilities ||
          typeof transportCapabilities !== "object" ||
          transportCapabilities.eventStreamReady !== 1)) ||
      !Array.isArray(v2.operations) ||
      (v2.deviceGrants !== undefined &&
        (!Array.isArray(v2.deviceGrants) ||
          !v2.deviceGrants.every((grant) => typeof grant === "string" && grant.length > 0) ||
          new Set(v2.deviceGrants).size !== v2.deviceGrants.length))
    ) {
      return null
    }
    // One operation can belong to several features: `agent_tool_host_control`
    // is both the plugin tool host (`external-agent.process-plane`) and the
    // sandbox tool host (`external-agent.sandbox-tools`), and each is gated on
    // its own feature. The operation list carries it once, attributed to one of
    // them, so any declaring feature is a valid attribution. Picking a single
    // "owner" by iteration order instead depended on key order, which the
    // Host's JSON serialization does not preserve, and rejected every manifest
    // that carried such an operation.
    const declaredOperations = new Map<string, Map<string, number>>()
    for (const [feature, descriptor] of Object.entries(v2.features ?? {})) {
      for (const operation of descriptor?.operations ?? []) {
        const owners = declaredOperations.get(operation) ?? new Map<string, number>()
        owners.set(feature, descriptor!.version)
        declaredOperations.set(operation, owners)
      }
    }
    if (
      v2.operations.length !== declaredOperations.size ||
      v2.operations.some((operation) => {
        if (!operation || typeof operation !== "object") return true
        const owners = declaredOperations.get(operation.name)
        return (
          typeof operation.name !== "string" ||
          !owners ||
          !owners.has(operation.feature) ||
          operation.featureVersion !== owners.get(operation.feature) ||
          typeof operation.healthy !== "boolean" ||
          (operation.reason !== undefined &&
            (typeof operation.reason !== "string" || operation.reason.length === 0))
        )
      }) ||
      new Set(v2.operations.map((operation) => operation.name)).size !== v2.operations.length
    ) {
      return null
    }
  }

  return candidate as HostFeatureManifest
}

/** Undefined until a Host manifest has been received; false for older Hosts. */
export function hostSupportsExternalAgentModelPlans(
  manifest: HostFeatureManifest | null | undefined
): boolean | undefined {
  if (!manifest) return undefined
  return supportsHostFeatureOperation(
    manifest,
    "external-agent.process-plane",
    EXTERNAL_AGENT_MODEL_PLAN_OPERATION
  )
}

/** What a Host said of one of this device's capabilities. */
export type DeviceGrantAnswer = "holds" | "lacks" | "unknown"

/**
 * The one grant gate (ADR-0253 D05): what a Host said of `capability` for this
 * device.
 *
 * `declared` is the `deviceGrants` a Host put in its feature manifest for the
 * caller: the SecurityStore capability snapshot the Host's own
 * `missing_capability` refusal checks (`inject_caller_device_grants`), so a
 * surface can stop asking for what it will be refused. No list (a v1
 * manifest, no manifest yet, a Host that could not read its store) is
 * `unknown`, and an unknown device keeps asking: the Host's 403 stays the
 * authority. A list, empty included, is the Host's answer: a capability not
 * on it is `lacks`.
 *
 * Not for `org.policy.manage`. The Host grants that from the caller's live org
 * role, not the device's grants (P6b), so an org admin's manifest never lists
 * it.
 */
export function deviceGrantAnswer(
  declared: readonly string[] | null | undefined,
  capability: string
): DeviceGrantAnswer {
  if (!Array.isArray(declared)) return "unknown"
  return declared.includes(capability) ? "holds" : "lacks"
}

/** Whether a Host has said this device does NOT hold `capability`. */
export function deviceLacksCapability(
  declared: readonly string[] | null | undefined,
  capability: string
): boolean {
  return deviceGrantAnswer(declared, capability) === "lacks"
}
