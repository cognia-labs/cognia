import type { ExecutionRunStatus } from "../execution/run"
import type { PluginBotTriggerKind } from "../plugin/plugin-bot"
import type { BotEventEnvelopeV1, BotEventResource } from "./event"
import type {
  BotApprovalDecisionV1,
  BotApprovalRequestV1,
  BotLogLevel,
  BotProgressUpdateV1,
  BotStepAttemptV1,
  BotWaitForEventInput,
} from "./run"

// `types/` may not import `lib/`, so these unions mirror `lib/db/bot-types.ts`.
// `lib/db/bot-types.test.ts` pins them identical at the type level.
export type BotDeliveryStatus =
  "pending" | "leased" | "running" | "parked" | "succeeded" | "failed" | "deadletter" | "dismissed"

export type BotInstallationStatus = "enabled" | "disabled" | "needs_setup"

export type BotScopeKind = "account" | "workspace" | "project"

/**
 * A monitoring Bot's last observation. `recordMonitor` merges writes so a late
 * one from an older run cannot undo a newer one: `lastSuccessAt` (the time the
 * successful scan observed) only moves forward, the `cursor` with it, and a
 * success clears only an error recorded before it was observed.
 */
export interface BotMonitorState {
  lastSuccessAt?: number
  /** `null` clears a recorded error. */
  lastError?: string | null
  /** When the host recorded `lastError`. Set by the host; a write's own value is ignored. */
  lastErrorAt?: number
  retryAt?: number
  cursor?: string
}

/** Host-owned publication checkpoints, safe for rebuilding monitoring after a restart. */
export interface BotPublicationReference {
  sourceRunId: string
  repository: string
  branch: string
  headSha: string
  snapshotId: string
  sourcePayload: unknown
}

export interface BotTriggerSnapshot {
  id: string
  kind: PluginBotTriggerKind
  armed: boolean
}

export interface BotCredentialSlotSnapshot {
  id: string
  optional: boolean
  /** Bound when the slot's binding names an account, session or adapter — never WHICH. */
  bound: boolean
}

/**
 * What the host will do with this installation's requests right now, as a
 * handler may know it: modes and yes/no answers, never which model, account
 * or grant. Present on `ctx.bots.getInstallation` (a run exists, so the
 * run's own policy ceiling applies); absent for lifecycle hooks.
 */
export interface BotInstallationReadiness {
  /**
   * A `decisionMode: "policy"` approval is answered by host policy. False
   * means it becomes a person's decision (the installation lacks an
   * autopilot grant without required write approval, or a ceiling narrows it).
   */
  policyDecisions: boolean
  /**
   * The model lane the installation's external agents run on: `gateway`
   * (a Cognia model, behind the per-request PII check and a hard cost
   * ceiling) or `native` (the agent's own login). Absent until chosen.
   */
  executionRoute?: "gateway" | "native"
}

export interface BotInstallationSnapshot {
  id: string
  createdAt: number
  activatedAt?: number
  config: Record<string, unknown>
  triggerState: Record<string, { cursor?: string }>
  monitor?: BotMonitorState
  webhookEnabled: boolean
  publications?: BotPublicationReference[]
  definitionId: string
  pinnedVersion: string
  status: BotInstallationStatus
  scope: { kind: BotScopeKind; workspaceId?: string; projectId?: string }
  triggers: BotTriggerSnapshot[]
  credentialSlots: BotCredentialSlotSnapshot[]
  readiness?: BotInstallationReadiness
}

/** One credential slot as it stands now. Never says which account it holds. */
export interface BotCredentialSlotAccess {
  id: string
  /** Somebody chose an account for the slot. */
  bound: boolean
  /** That account is still there, switched on and not revoked or suspended. */
  usable: boolean
  /**
   * Stands in for the account: the same while the slot holds the same one,
   * different once it holds another. Compare it, never read it. Absent while
   * the slot is unbound.
   */
  revision?: string
}

/**
 * One installed Bot of the calling plugin, readable with no run open.
 *
 * What a Bot read through a slot is still the person's to show while the
 * installation is listed, `status` is `enabled`, and the slot is `usable` with
 * the `revision` it had when the content was read. Otherwise the access that
 * content came from is gone.
 */
export interface BotInstallationAccess extends Pick<
  BotInstallationSnapshot,
  "id" | "definitionId" | "status" | "scope" | "config"
> {
  /** Takes no new work until a person resumes it. Its access is unchanged. */
  paused: boolean
  credentialSlots: BotCredentialSlotAccess[]
}

/**
 * One delivery as a handler may see it: enough to answer "is there work for
 * resource X", never the payload — payloads are untrusted and unbounded, and
 * a handler that needs one re-reads its own record by `eventId`.
 */
export interface BotDeliverySummary {
  id: string
  eventId: string
  triggerId: string
  type: string
  status: BotDeliveryStatus
  runId?: string
  resource?: BotEventResource
  correlation?: string
  receivedAt: number
  nextAttemptAt?: number
  attempts: number
}

export interface BotEnqueueInput {
  triggerId: string
  eventId: string
  type: string
  payload: unknown
  resource?: BotEventResource
  correlation?: string
}

/**
 * A memoized step hands back its checkpointed value; any other begin hands back
 * the attempt the caller is about to run, as `BotStepAttemptV1`.
 */
export type BotStepBeginResult =
  { memoized: true; value: unknown } | ({ memoized: false } & BotStepAttemptV1)

export type BotWaitOutcome<T> =
  | { status: "settled"; value: T }
  /**
   * The run must leave the queue. Only ever seen by cross-process callers:
   * an in-process handler uses `ctx.step` and gets `BotRunParkedError` thrown
   * instead of this outcome.
   */
  | { status: "parked"; stepName: string; resumeAt: number; waitingFor?: string }

/**
 * Another Bot or Squad this installation may contact. Only the user opens a
 * connection, in the app; a plugin cannot.
 */
export interface BotPeer {
  /** What `sendPeerMessage` takes as `to`. */
  id: string
  kind: "bot" | "squad"
  name: string
  description?: string
  capabilities: string[]
  /** A `notices` peer is informed and never started. */
  accepts: "notices" | "requests"
}

export interface BotPeerMaterialInput {
  name: string
  /** Default `text/plain`. */
  mimeType?: string
  content: string
}

export interface BotPeerMessageInput {
  /**
   * A `request` starts the peer and is answered. A `notice` is stored for the
   * peer to read the next time it runs.
   */
  kind: "notice" | "request"
  /** A `BotPeer.id`. Left out, the peer that best matches `need` is used. */
  to?: string
  need?: string
  /**
   * Names this message within the run. A re-entered handler that sends the
   * same key again gets the first message back, not a second one. Left out,
   * the content names it.
   */
  key?: string
  /** At most 160 characters. */
  subject: string
  /** At most 8,000 characters. Put longer content in `materials`. */
  text: string
  /** Small structured content, at most 16 KiB. */
  data?: Record<string, unknown>
  /** At most 8, 256 KiB together. Read by the peer only when it needs them. */
  materials?: BotPeerMaterialInput[]
  /** How long a request may wait to start. Default and maximum: 24 hours. */
  expiresInMs?: number
}

export type BotPeerSendRefusal =
  /** The run belongs to no Bot or Squad. */
  | "not_a_party"
  | "invalid"
  | "too_large"
  /** No such peer, or none matches the need. */
  | "unknown_recipient"
  /** The user has not connected the two, or only for notices. */
  | "not_allowed"
  /** The peer cannot run a request now. */
  | "unavailable"
  | "personal_data"
  /** This key already named a different message. */
  | "key_reused"
  | "too_many"
  /** The peer is already part of this exchange. */
  | "loop"
  | "too_deep"

export type BotPeerSendResult =
  | { status: "sent"; messageId: string; to: { id: string; name: string }; duplicate: boolean }
  | { status: "refused"; reason: BotPeerSendRefusal }

export type BotPeerRequestOutcome = "completed" | "failed" | "declined" | "expired" | "cancelled"

export interface BotPeerMaterial {
  name: string
  mimeType: string
  bytes: number
}

export interface BotPeerMessage {
  id: string
  kind: "notice" | "request"
  from: { id: string; name: string }
  to: { id: string; name: string }
  subject: string
  /** Empty once the message is older than 14 days. */
  text: string
  data?: Record<string, unknown>
  materials: BotPeerMaterial[]
  /**
   * `stored` and `read` for a notice. A request is `waiting` until the user or
   * the connection's settings let it start, then `running`, then its outcome.
   */
  status: "stored" | "read" | "waiting" | "running" | BotPeerRequestOutcome
  createdAt: number
  /** The peer's answer to a settled request. */
  reply?: { text: string; error?: string; materials: BotPeerMaterial[] }
}

/** All calls are scoped by a live run owned by the calling plugin. */
export interface PluginBotsAPI {
  getInstallation(runId: string): Promise<BotInstallationSnapshot>
  /**
   * This plugin's Bots installed on this Host as they stand now. Needs no run,
   * so a view can ask while its Bot is idle or switched off.
   */
  listInstallations(): Promise<BotInstallationAccess[]>
  /**
   * Called with the current list once, then with the whole list after every
   * change to it: a Bot switched off, reconfigured or uninstalled, an account
   * switched, suspended, revoked or removed. An uninstalled Bot is no longer in
   * the list. Returns the disposer.
   */
  onInstallationsChange(
    handler: (installations: BotInstallationAccess[]) => void | Promise<void>
  ): () => void
  enqueue(runId: string, input: BotEnqueueInput): Promise<{ deliveryId: string }>
  /**
   * Cancel this installation's unsettled deliveries about one resource.
   * `resourceKind` and `resourceScope` narrow the match, since a resource id
   * is unique only within its kind and scope (pull request 7 of two
   * repositories). `exceptEventId` keeps one event: the id `listDeliveries`
   * returns, or the record id it was enqueued with.
   */
  cancelResource(
    runId: string,
    input: {
      resourceId: string
      resourceKind?: string
      resourceScope?: string
      exceptEventId?: string
      exceptRevision?: string
    }
  ): Promise<number>
  recordMonitor(runId: string, patch: BotMonitorState): Promise<void>
  /**
   * Claim a step for this run, or hand back what it already produced. The
   * cross-process half of `ctx.step.run` — in-process handlers never call it.
   */
  stepBegin(runId: string, name: string): Promise<BotStepBeginResult>
  /** Record a step's output. Idempotent for a canonically equal value. */
  stepComplete(runId: string, name: string, value: unknown): Promise<void>
  /** Record a step's failure so the next entry knows which attempt it is on. */
  stepFail(runId: string, name: string, error: string): Promise<void>
  /**
   * Wait on a human decision. The `parked` outcome is only ever seen by
   * cross-process callers; in-process handlers use `ctx.step` and get
   * `BotRunParkedError` thrown.
   */
  waitForApproval(
    runId: string,
    name: string,
    request: BotApprovalRequestV1
  ): Promise<BotWaitOutcome<BotApprovalDecisionV1>>
  /**
   * Wait on a matching event, or the timeout. Resolves `settled` with `null`
   * on timeout. The `parked` outcome is only ever seen by cross-process
   * callers; in-process handlers use `ctx.step` and get `BotRunParkedError`
   * thrown.
   */
  waitForEvent(
    runId: string,
    name: string,
    input: BotWaitForEventInput
  ): Promise<BotWaitOutcome<BotEventEnvelopeV1 | null>>
  /** Append a handler log line to the run journal. */
  log(
    runId: string,
    level: BotLogLevel,
    message: string,
    data?: Record<string, unknown>
  ): Promise<void>
  /** Append a handler progress update to the run journal. */
  progress(runId: string, update: BotProgressUpdateV1): Promise<void>
  /**
   * Merge `cursor`/`watermark` into a `poll`/`derivedState` trigger's
   * host-stored runtime state. Other keys (edge memory, debounce) are
   * host-owned and rejected.
   */
  writeTriggerState(
    runId: string,
    input: { triggerId: string; cursor?: string; watermark?: number }
  ): Promise<void>
  /**
   * Arm or disarm one declared trigger. Disarming the trigger that owns the
   * current run does not cancel the run; it stops future deliveries.
   */
  setTriggerArmed(runId: string, input: { triggerId: string; armed: boolean }): Promise<void>
  /**
   * Deliveries this installation has received, newest first. Summary rows
   * only — no payload, and nothing mirrored from another Host.
   */
  listDeliveries(
    runId: string,
    query?: {
      resourceId?: string
      resourceIdPrefix?: string
      triggerId?: string
      status?: BotDeliveryStatus[]
      offset?: number
      limit?: number
    }
  ): Promise<BotDeliverySummary[]>
  /**
   * Read a sibling run's recorded result. `null` when the run is unknown or
   * belongs to another installation — no existence oracle across tenants.
   */
  getRunResult(
    runId: string,
    input: { runId: string }
  ): Promise<{ status: ExecutionRunStatus; summary?: string; output?: unknown } | null>
  /**
   * Publish a plugin-namespaced event (`<pluginId>.<dotted>`) onto the Bot
   * plane. Provenance chains from this run's cause, so the loop guard and
   * depth cap apply; a re-entered handler emitting the same payload dedupes
   * onto the same derived id.
   */
  emit(
    runId: string,
    input: { type: string; payload: unknown; resource?: BotEventResource }
  ): Promise<{ matchedInstallations: number }>
  /**
   * The Bots and Squads the user connected this installation to, the best
   * match for `need` first.
   */
  listPeers(runId: string, query?: { need?: string }): Promise<BotPeer[]>
  /**
   * Send one peer a request or a notice. A refusal is a result, not an error.
   * To wait for the answer, call `waitForEvent` with the message id as `key`:
   * it resolves with a `bot.peer.reply` event.
   */
  sendPeerMessage(runId: string, input: BotPeerMessageInput): Promise<BotPeerSendResult>
  /** A message this installation sent or received; `null` for any other id. */
  getPeerMessage(runId: string, input: { messageId: string }): Promise<BotPeerMessage | null>
  /** The notices not read yet. Reading marks them read. */
  takePeerNotices(runId: string): Promise<BotPeerMessage[]>
  /** One material's content: the answer's, else the message's. `null` when it is not kept. */
  readPeerMaterial(
    runId: string,
    input: { messageId: string; name: string }
  ): Promise<string | null>
  /** Call off a request this installation sent. `false` when it already ended. */
  cancelPeerRequest(runId: string, input: { messageId: string }): Promise<boolean>
}
