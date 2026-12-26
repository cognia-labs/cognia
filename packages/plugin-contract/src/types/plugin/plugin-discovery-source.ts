/**
 * Discovery sources (`manifest.discoverySources`, ADR-0279): what another tool
 * on this Host already knows, such as its worktrees, hosts or model services.
 *
 * A source reads one endpoint and returns records. The Host shows them on the
 * device page and beside matching worktrees. They give the plugin, the agent
 * and the scheduler nothing: a found host is not a device, and a found project
 * is not a workspace until the user opens it.
 */

import type { ExternalServiceRisk } from "../external-service"
import type { PluginContributionBackend } from "./plugin"
import type { PluginEndpointsAPI } from "./plugin-endpoint"

export type DiscoveryRecordKind = "service" | "worktree" | "project" | "host" | "environment"

export interface PluginDiscoveryReadDef {
  id: string
  label: string
  labelKey?: string
  /** The kinds of record this read returns. Others are dropped. */
  records: DiscoveryRecordKind[]
  /**
   * The tool connects to other machines for this read. It then runs only when
   * the user asks for it, after the page said what will happen.
   */
  contactsOtherMachines?: boolean
}

export interface PluginDiscoveryActionDef {
  id: string
  label: string
  labelKey?: string
  /** The kinds of record that offer this action. */
  records: DiscoveryRecordKind[]
  /** `write` and `destructive` ask the user every time. */
  risk: ExternalServiceRisk
}

/** One entry of `manifest.discoverySources[]`. */
export interface PluginDiscoverySourceDef {
  id: string
  label: string
  labelKey?: string
  /** An id from `manifest.endpoints[]`. */
  endpoint: string
  /** Oldest version of the tool that this adapter reads. */
  minimumToolVersion?: string
  reads: PluginDiscoveryReadDef[]
  actions?: PluginDiscoveryActionDef[]
  /** `js` only. Declared for symmetry with other code contributions. */
  backend?: PluginContributionBackend
  /** Relative module path, imported on enable. */
  entry?: string
  /** Export name of the {@link PluginDiscoveryAdapterFactory} in `entry`. */
  export?: string
}

/** Whose directory a path is, as the tool itself reports it. */
export type DiscoveryPlace = "this-host" | "another-host" | "unknown"

interface DiscoveryRecordBase {
  /** Stable within the source. Not shown. */
  id: string
  name: string
  /**
   * A key of the manifest's `i18n`, for a name or a detail that the plugin wrote
   * itself. The Host keeps one answer for readers of every language, so
   * `ctx.i18n.t` would put the language of the Host in it.
   */
  nameKey?: string
  /** One short line, such as "saved, not connected". */
  detail?: string
  detailKey?: string
}

export type DiscoveryRecord = DiscoveryRecordBase &
  (
    | { kind: "service"; engine?: string; models: string[] }
    | { kind: "worktree"; path: string; place: DiscoveryPlace; branch?: string }
    | { kind: "project"; path: string; place: DiscoveryPlace }
    | { kind: "host"; sshAlias?: string; platform?: string }
    | { kind: "environment"; platform?: string; toolVersion?: string }
  )

export interface DiscoveryReadResult {
  records: DiscoveryRecord[]
  /** `false` when the tool says that it left something out. */
  complete: boolean
  toolVersion?: string
}

export type DiscoveryFailureReason =
  | "not-running"
  | "unsupported-version"
  | "unexpected-output"
  | "sign-in-required"
  | "access-denied"
  | "unreachable"

/**
 * What an adapter throws when it knows why a read failed. An error with another
 * `reason`, or none, is shown as a fault of the plugin. Errors of
 * `ctx.endpoints` can pass through as they are.
 */
export interface DiscoveryFailure extends Error {
  reason: DiscoveryFailureReason
}

export interface PluginDiscoveryAdapter {
  read(request: {
    readId: string
    endpointId: string
    signal: AbortSignal
  }): Promise<DiscoveryReadResult>
  runAction?(request: {
    actionId: string
    endpointId: string
    record: DiscoveryRecord
    /** Pass it on to `ctx.endpoints`. */
    actionRunId: string
    signal: AbortSignal
  }): Promise<{ message?: string } | void>
}

/** The module export that `export` names. The context is the plugin's `ctx`. */
export type PluginDiscoveryAdapterFactory<
  Context extends { endpoints: PluginEndpointsAPI } = { endpoints: PluginEndpointsAPI },
> = (context: Context) => PluginDiscoveryAdapter | Promise<PluginDiscoveryAdapter>
