import { sha256 } from "@noble/hashes/sha2.js"
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js"
import type { OutboundRecipientGrant } from "@cognia/agent-config-types/action-review"
import type {
  IntegrationAccount,
  IntegrationActionJob,
  IntegrationAuditEntry,
  IntegrationEventEnvelope,
  IntegrationSubscription,
} from "@cognia/plugin-contract/types/plugin/plugin-integration"

/**
 * An integration account as the host stores it: the public account, plus what
 * only the host reads.
 *
 * `outboundRecipients` is the repositories any unattended write through this
 * account may reach (ADR-0239, `integration-account:<id>`). A person
 * writes it in the integration hub (`setIntegrationAccountOutboundRecipients`);
 * an account patch cannot carry it, and the plugin API strips it from every
 * account it returns, so no plugin can read or widen it.
 *
 * `installation` is what GitHub last said about the App installation behind
 * the account; absent means nothing keeps it from working. `enabled` stays the
 * person's own switch.
 */
export type IntegrationAccountRow = IntegrationAccount & {
  outboundRecipients?: OutboundRecipientGrant[]
  installation?: "suspended" | "revoked"
  /** When GitHub said what `installation` and the granted permissions tell. */
  installationAsOf?: GithubFactTime
  webhookChange?: GithubWebhookChange
  /** The address GitHub last confirmed for the App's webhook. */
  githubWebhookUrl?: string
  deliveryCatchUp?: GithubDeliveryCatchUp
  repoWebhooks?: GithubRepoWebhook[]
  /**
   * The token this account had before it joined a connection with several
   * (ADR-0287). It comes first among tokens that fit a request equally well.
   */
  connectionKeyId?: string
  /**
   * What a person had allowed before the account joined its connection. The
   * grant names the plugin's operations, so it waits until the plugin runs.
   */
  accessWhenReady?: "read" | "write" | "full"
}

/**
 * How recent something GitHub said is. Events arrive and are replayed in any
 * order, and only a later one may replace what an earlier one said.
 */
export interface GithubFactTime {
  /** The installation's `updated_at` in seconds, as the event or answer carries it. */
  updatedAt?: number
  /** When this Host first got it, as an ISO time. */
  receivedAt: string
}

/** A repository webhook this Host created for a token account. */
export interface GithubRepoWebhook {
  /** `owner/name`, in lower case. */
  repository: string
  hookId: number
  /** The events this Host asked for. Any other on the hook is somebody else's. */
  events: string[]
}

/**
 * A change of a GitHub App's webhook secret that is not finished. The next run
 * picks it up where it stopped (`lib/integrations/github-webhook.ts`).
 */
export interface GithubWebhookChange {
  /** Keyring handle of the secret GitHub is being given. */
  secretHandle: string
  webhookUrl: string
  /** Set once GitHub took it and the App's accounts point at `secretHandle`. */
  switched?: true
  /** Handles no account uses any more; deleted when the listener has the new secret. */
  retiredHandles: string[]
}

/**
 * How far this Host got through the deliveries a GitHub App failed to make.
 * Every account of the App carries the same record. It says nothing about
 * their health, and no health check writes it.
 */
export interface GithubDeliveryCatchUp {
  /** When GitHub was last asked successfully. */
  checkedAt?: string
  /** The newest delivery attempt read so far. */
  newestId?: string
  /**
   * Older stretches a pass had no time for, newest first: go on at `cursor`
   * (the newest attempt when absent) down to `untilId`.
   */
  unread: Array<{ cursor?: string; untilId?: string }>
  /** Events known to have arrived in the end whose failure may still be unread. */
  settledGuids: string[]
  missed: GithubMissedDelivery[]
  /** GitHub asked this Host to wait until then. */
  pausedUntil?: string
  /** Why the last pass stopped; absent when it did not fail. */
  error?: { status?: number; at: string }
}

/** One event GitHub could not deliver, by the GUID all its attempts share. */
export interface GithubMissedDelivery {
  guid: string
  /** The newest failed attempt: the one to ask GitHub to repeat. */
  deliveryId: string
  event?: string
  /** The installation it is about, which is an account's `remoteAccountId`. */
  installationId?: string
  /** When GitHub first tried; it repeats a delivery for three days. */
  firstTriedAt: string
  /**
   * `requested`: GitHub took the request, which does not mean the event
   * arrived. A later attempt with the same GUID tells.
   */
  state: "waiting" | "requested" | "gaveUp"
  /** Redeliveries asked for so far. */
  requests: number
  /** When to ask next, or when to stop waiting for a requested delivery. */
  dueAt?: string
  gaveUpBecause?: "tooOld" | "refused" | "stillFailing"
}

/**
 * `enabled` is the person's switch. `resourceRemoved` is the service's word
 * that the account can no longer reach the subscribed resource. Whether events
 * are taken also depends on the account: `subscriptionBlock`.
 */
export type IntegrationSubscriptionRow = IntegrationSubscription & {
  resourceRemoved?: true
  /** When GitHub said whether the account reaches the resource. */
  resourceAsOf?: GithubFactTime
}
export type IntegrationActionJobRow = IntegrationActionJob & {
  /** Host only: the write a person confirmed after reading all of it (`confirmed-write.ts`). */
  confirmedDigest?: string
}
export type IntegrationAuditRow = IntegrationAuditEntry

/**
 * The consumers a stored integration event is projected onto. `lifecycle` runs
 * first because it can change the subscriptions; the others run side by side.
 * Every one of them is idempotent per event (the workflow occurrence key, the
 * Bot delivery dedup key, the inbox message id, and the lifecycle and board
 * refresh being level-setting), which is what makes re-running an unfinished
 * one after a crash safe.
 */
export const INTEGRATION_PROJECTION_STEPS = [
  "lifecycle",
  "workflow",
  "bots",
  "issues",
  "inbox",
] as const

export type IntegrationProjectionStep = (typeof INTEGRATION_PROJECTION_STEPS)[number]

/**
 * What every consumer knows one event by: the account it arrived on, the
 * delivery that carried it, and its id inside that delivery. A provider's ids
 * are only unique per account, and one delivery may carry several events, so
 * the stored row, the workflow occurrence, the Bot event and the inbox message
 * all use this one value. Fixed size, so ids derived from it stay bounded.
 */
export function integrationEventIdentity(
  event: Pick<IntegrationEventEnvelope, "accountId" | "deliveryId" | "id">
): string {
  return integrationDigest([event.accountId, event.deliveryId, event.id])
}

/** Order-sensitive digest of a list of ids; JSON keeps their boundaries apart. */
export function integrationDigest(parts: ReadonlyArray<string | null>): string {
  return bytesToHex(sha256(utf8ToBytes(JSON.stringify(parts))))
}

/** Why a target was settled without taking the event. */
export type IntegrationTargetSkipReason =
  /** A person paused the trigger; the event is not replayed when it resumes. */
  | "paused"
  /** The workflow, trigger, subscription or inbox view no longer exists. */
  | "gone"
  /** The consumer declined the event. */
  | "ignored"

export interface IntegrationTargetState {
  /** `pending` and `failed` are still owed; `failed` has been tried. */
  status: "pending" | "admitted" | "skipped" | "failed"
  reason?: IntegrationTargetSkipReason
  /** Bounded error class of the last failed attempt, never a raw message. */
  errorCode?: string
}

/** One published workflow trigger that matched when the event was first dispatched. */
export interface IntegrationWorkflowTarget extends IntegrationTargetState {
  workflowId: string
  nodeId: string
  /** The run this Host reserved, once admitted here. */
  runId?: string
  /** The durable handoff, once admitted by another Host. */
  dispatchId?: string
}

/** One subscription that delivered the event to an inbox conversation. */
export interface IntegrationInboxTarget extends IntegrationTargetState {
  subscriptionId: string
  projectionId: string
  sessionId?: string
}

export interface IntegrationProjectionStepState {
  status: "pending" | "complete"
  /** Bounded error class of the last failed attempt, never a raw message. */
  errorCode?: string
}

/**
 * How far each consumer got. The targets are written before the first dispatch
 * and a retry works only on them, so a workflow published, a Bot installed or a
 * subscription added later never receives an old event. An absent target list
 * means the step has not worked its targets out yet.
 */
export interface IntegrationProjectionSteps {
  lifecycle: IntegrationProjectionStepState
  workflow: IntegrationProjectionStepState & { targets?: IntegrationWorkflowTarget[] }
  bots: IntegrationProjectionStepState & {
    /** The Bot installations still owed the event. */
    retryInstallationIds?: string[]
  }
  issues: IntegrationProjectionStepState
  inbox: IntegrationProjectionStepState & { targets?: IntegrationInboxTarget[] }
}

/**
 * - `pending` has at least one unfinished step and is due at `projectionDueAt`,
 *   which is also the claim lease while a pass is in flight.
 * - `waiting` cannot be dispatched for a reason that is nobody's failure and
 *   costs no attempt: the account is paused (no `projectionDueAt`, it waits as
 *   long as the pause lasts), or the integration's plugin is not registered
 *   (given up on at `projectionDueAt`). Recovery does not read these rows until
 *   the account can receive again.
 * - `deadletter` was given up on. A person or a redelivery can resume it until
 *   it is removed at `projectionDueAt`.
 *
 * A row without a state is never projected.
 */
export type IntegrationProjectionState = "pending" | "waiting" | "complete" | "deadletter"

/**
 * The stored event: the public envelope plus host-local projection
 * bookkeeping. The bookkeeping never leaves this table; plugins and workflow
 * payloads only ever see the envelope.
 */
export type IntegrationEventRow = Omit<IntegrationEventEnvelope, "id"> & {
  /** {@link integrationEventIdentity}. */
  id: string
  /** The id the plugin gave the event inside its delivery. */
  eventId: string
  projectionSteps?: IntegrationProjectionSteps
  projectionState?: IntegrationProjectionState
  /** Epoch ms at which the current state ends; see {@link IntegrationProjectionState}. */
  projectionDueAt?: number
  projectionAttempts?: number
  /** Minted by each claim. Only its holder may record what the pass achieved. */
  projectionClaim?: string
}
