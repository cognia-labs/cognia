/**
 * The contract between the sync engine and a provider (spec 2026-09-06, D1).
 *
 * A provider knows one remote system: how to find its bindings among a
 * container's resources, how to read what changed, and how to write a patch
 * back. It knows nothing about Dexie, events, conflicts or the board. The
 * engine (`./engine.ts`) owns all of that, so a Lark tasklist, a GitHub
 * repository and a plugin's Jira instance all reconcile the same way.
 */

import type {
  IssueSyncProvider as PortableProvider,
  PullOptions as PortablePullOptions,
  PullPage as PortablePullPage,
  PullPageOptions as PortablePullPageOptions,
  PullResult as PortablePullResult,
  RemoteIssue,
  RemoteLink as PortableRemoteLink,
} from "@cognia/plugin-contract/lib/issues/sync/types"
import type { PersonalCredentialContext } from "@/lib/execution/personal-credential"
import type { IssueSyncBinding } from "@cognia/plugin-contract/lib/issues/sync/types"
import type { ExternalSyncOutcome, ExternalSyncTarget } from "@/lib/external-services/sync/types"
export type {
  IssueSyncBinding,
  IssueSyncResourceDescriptor,
  IssueSyncResourceSchema,
  PluginIssueSyncProviderDef,
  PushOutcome,
  RemoteCycle,
  RemoteIssue,
  RemotePatch,
} from "@cognia/plugin-contract/lib/issues/sync/types"

export interface ReconcileOutcome {
  status: ExternalSyncOutcome["status"]
  errorCode?: string
  tombstoned: number
  pages: number
  binding: IssueSyncBinding
  created: number
  updated: number
  pushed: number
  queued: number
  /**
   * Local edits a person refused to send (the held write was cancelled, or
   * the outbound policy fenced it). They stay on the board, unsent, until a
   * new edit of the same fields asks again.
   */
  refused: number
  conflicts: number
  linked: number
  cycles: number
  notModified: boolean
  truncated: boolean
}

export class IssueSyncOutcomeError extends Error {
  constructor(readonly code: string) {
    super(`Issue sync failed: ${code}`)
    this.name = "IssueSyncOutcomeError"
  }
}

/**
 * A push whose write ended without reaching the remote, thrown by a provider
 * whose writes go through a job queue (the integration broker).
 *
 * - `failed`: the write failed for good (a non-retryable error, or out of
 *   attempts). The engine fails the pass so the core backs off, and moves the
 *   ref's retry generation on, so the next pass sends the same edit as a new
 *   write instead of replaying the dead one.
 * - `refused`: a person said no (cancelled the held write, or the outbound
 *   policy fenced the recipient after a refusal). The engine reports it and
 *   leaves the edit unsent; the same edit replays the same decision, and only
 *   a new edit asks again.
 *
 * `PushOutcome` (plugin contract) only knows `applied` and `queued`, so a
 * terminal job cannot be a return value.
 */
export class IssueSyncPushError extends Error {
  constructor(
    readonly reason: "failed" | "refused",
    readonly job: { id: string; status: string; error?: string }
  ) {
    super(`Issue sync write ${job.id} ${job.status}${job.error ? `: ${job.error}` : ""}`)
    this.name = "IssueSyncPushError"
  }
}

export interface IssueSyncFailure {
  binding: IssueSyncBinding
  error: unknown
}

/** A pull request with the commit its checks belong to. */
export interface RemoteLink extends PortableRemoteLink {
  /**
   * The head commit this pass saw. `ciState` is that commit's; without one,
   * checks recorded for another head no longer say anything.
   */
  headSha?: string
  /** Whether the checks were read this pass, even when the commit has none. */
  checksRead?: boolean
}

export type PullPage = Omit<PortablePullPage, "links"> & { links?: RemoteLink[] }
export type PullResult = Omit<PortablePullResult, "links"> & { links?: RemoteLink[] }

/** Invocation proof stays in Host types and never crosses plugin callbacks. */
export interface PullOptions extends PortablePullOptions {
  credentialContext?: PersonalCredentialContext
}
export interface PullPageOptions extends PortablePullPageOptions {
  credentialContext?: PersonalCredentialContext
}

/** Invocation proof and preparation are Host-only; public callbacks receive portable arguments. */
export interface IssueSyncProvider extends Omit<
  PortableProvider,
  "pull" | "pullPage" | "confirmDeparted" | "push" | "create"
> {
  readonly connectionRef?: ExternalSyncTarget["connectionRef"]
  prepare?(
    binding: IssueSyncBinding,
    credentialContext?: PersonalCredentialContext
  ): Promise<{
    provider: IssueSyncProvider
    connectionRef?: ExternalSyncTarget["connectionRef"]
    consumerPluginId?: string
    consumerKind?: "integration"
  }>
  pullPage?: (binding: IssueSyncBinding, options: PullPageOptions) => Promise<PullPage>
  /**
   * Read these items again, whatever the change feed says, leaving out what
   * cannot be read. The engine asks for items holding a refused remote change;
   * without this it re-reads the whole container while one is held.
   */
  readItems?: (
    binding: IssueSyncBinding,
    externalIds: readonly string[],
    options: { signal?: AbortSignal; credentialContext?: PersonalCredentialContext }
  ) => Promise<RemoteIssue[]>
  /**
   * Observe links already on the board by their exact id. A pull request a run
   * opened need not name its issue, and an old one falls out of the recent
   * list, so the pull's text matches only ever discover new links.
   */
  observeLinks?: {
    /** The ref provider the links are stored under. */
    readonly provider: string
    read(
      binding: IssueSyncBinding,
      externalIds: readonly string[],
      options: { signal?: AbortSignal; credentialContext?: PersonalCredentialContext }
    ): Promise<RemoteLink[]>
  }
  confirmDeparted?: (
    binding: IssueSyncBinding,
    ids: Parameters<NonNullable<PortableProvider["confirmDeparted"]>>[1],
    options: Parameters<NonNullable<PortableProvider["confirmDeparted"]>>[2] & {
      credentialContext?: PersonalCredentialContext
    }
  ) => ReturnType<NonNullable<PortableProvider["confirmDeparted"]>>
  pull(binding: IssueSyncBinding, options: PullOptions): Promise<PullResult>
  push?: (
    ...args: [
      Parameters<NonNullable<PortableProvider["push"]>>[0],
      Parameters<NonNullable<PortableProvider["push"]>>[1],
      Parameters<NonNullable<PortableProvider["push"]>>[2],
      Parameters<NonNullable<PortableProvider["push"]>>[3],
      Parameters<NonNullable<PortableProvider["push"]>>[4] & {
        credentialContext?: PersonalCredentialContext
      },
    ]
  ) => ReturnType<NonNullable<PortableProvider["push"]>>
  create?: (
    binding: IssueSyncBinding,
    issue: Parameters<NonNullable<PortableProvider["create"]>>[1],
    credentialContext?: PersonalCredentialContext
  ) => ReturnType<NonNullable<PortableProvider["create"]>>
}
