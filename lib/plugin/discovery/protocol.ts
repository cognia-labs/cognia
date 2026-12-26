/**
 * Wire shapes of the three Host commands behind "Other tools" (ADR-0279).
 *
 * The client (`./client.ts`) and the Host's handlers (`./host-rpc.ts`) share
 * them. `scripts/build/companion-request-schema-contracts.mjs` mirrors the
 * requests, `protocol/companion-response-schemas.json` the answers.
 *
 * A path or an address goes to the client to be read. It never comes back as
 * something to run or to store: the client answers with an id or a one-time
 * token.
 */

import type { ExternalServiceRisk } from "@cognia/plugin-contract/types/external-service"
import type {
  DiscoveryFailureReason,
  DiscoveryRecord,
  DiscoveryRecordKind,
} from "@cognia/plugin-contract/types/plugin/plugin-discovery-source"
import type {
  PluginEndpointKind,
  PluginEndpointState,
} from "@cognia/plugin-contract/types/plugin/plugin-endpoint"

import type { PreparedEndpoint } from "@/lib/plugin/endpoints/adding"
import type { EndpointHostPlatform } from "@/lib/plugin/endpoints/native"
import type { SignInCallback, SignInStart, SignInStatus } from "@/lib/plugin/endpoints/sign-in"

export const DISCOVERY_READ_COMMAND = "discovery_read"
export const DISCOVERY_MUTATE_COMMAND = "discovery_mutate"
export const MCP_SIGN_IN_COMMAND = "mcp_sign_in"

/** Rows of one read. What is left out makes the read incomplete. */
export const MAX_DISCOVERY_RECORDS = 500
/** Paths of one `worktree_sources` request. */
export const MAX_WORKTREE_PATHS = 500

/** Something that the user can add. */
export interface DiscoveryKind {
  pluginId: string
  pluginName: string
  declarationId: string
  kind: PluginEndpointKind
  label: string
}

export interface DiscoveryRead {
  sourceId: string
  readId: string
  label: string
  records: DiscoveryRecordKind[]
  contactsOtherMachines: boolean
}

export interface DiscoveryAction {
  sourceId: string
  actionId: string
  label: string
  records: DiscoveryRecordKind[]
  risk: ExternalServiceRisk
}

/** An endpoint that the user added, with what can be read from it. */
export interface DiscoverySource {
  pluginId: string
  pluginName: string
  declarationId: string
  endpointId: string
  kind: PluginEndpointKind
  label: string
  /** The path or address. */
  target: string
  state: PluginEndpointState
  isThisHost: boolean
  /** The end of an MCP sign-in, when the server told it. */
  signInExpiresAtMs?: number
  reads: DiscoveryRead[]
  actions: DiscoveryAction[]
}

export interface DiscoveryOverview {
  platform: EndpointHostPlatform
  /** `false` on a Host where no source works yet. */
  supported: boolean
  kinds: DiscoveryKind[]
  sources: DiscoverySource[]
}

/** Why there is nothing new to show. A closed list: plugins cannot add text. */
export type DiscoveryFailureCode =
  | DiscoveryFailureReason
  | "program-missing"
  | "confirmation-required"
  | "timeout"
  | "cancelled"
  | "plugin-error"

export type DiscoveryRecordView = DiscoveryRecord & {
  /** The Cognia workspace on this Host whose folder it is. */
  workspaceId?: string
}

export interface DiscoveryRecords {
  /** From the last read that worked, also when this one failed. */
  records: DiscoveryRecordView[]
  complete: boolean
  readAt?: number
  toolVersion?: string
  failure?: { code: DiscoveryFailureCode; minimumVersion?: string }
}

interface ReadTarget {
  pluginId: string
  endpointId: string
  sourceId: string
  readId: string
}

export type DiscoveryReadRequest =
  | { op: "overview"; locale: string }
  | ({ op: "records"; requestId: string; locale: string; refresh?: boolean } & ReadTarget)
  | { op: "worktree_sources"; requestId: string; locale: string; paths: string[] }
  | { op: "cancel"; requestId: string }
  | ({ op: "action_preview"; actionId: string; recordId: string; locale: string } & ReadTarget)
  | { op: "sign_in_status"; pluginId: string; endpointId: string }

/** What the confirmation shows. The Host built it from its own last read. */
export interface DiscoveryActionPreview {
  token: string
  pluginName: string
  sourceLabel: string
  actionLabel: string
  risk: ExternalServiceRisk
  recordName: string
  recordPath?: string
}

export interface DiscoveryReadResults {
  overview: DiscoveryOverview
  records: DiscoveryRecords
  /** One entry for each path that a source knows. */
  worktree_sources: { path: string; labels: string[] }[]
  cancel: null
  action_preview: DiscoveryActionPreview
  sign_in_status: SignInStatus
}

export type DiscoveryMutateRequest =
  | {
      op: "add_prepare"
      pluginId: string
      declarationId: string
      value?: string
      replaces?: string
      locale: string
    }
  | { op: "add_confirm"; token: string; label?: string }
  | { op: "remove"; pluginId: string; endpointId: string }
  | { op: "action_run"; token: string }

export interface DiscoveryMutateResults {
  add_prepare: PreparedEndpoint
  add_confirm: { pluginId: string; endpointId: string; kind: PluginEndpointKind }
  remove: null
  /** `message` is one plain line from the plugin. */
  action_run: { message?: string }
}

export type McpSignInRequest =
  | { op: "start"; pluginId: string; endpointId: string; callback: SignInCallback }
  | { op: "complete"; attemptId: string; code: string; state: string; iss?: string }
  | { op: "cancel"; attemptId: string }

export interface McpSignInResults {
  start: SignInStart
  complete: null
  cancel: null
}

/**
 * - `gone`: the plugin, the endpoint or the record is no longer there.
 * - `expired`: the token was used, is too old or belongs to another device.
 * - `failed`: it was tried. The log of the Host has the reason.
 */
export type DiscoveryErrorCode = "gone" | "expired" | "failed"

export type DiscoveryWireResult<T> =
  { ok: true; value: T } | { ok: false; error: { code: DiscoveryErrorCode } }
