/**
 * The plugin contract's share of `lib/plugin/api/delivery-decisions-api.ts`,
 * which re-exports these: `ctx.deliveryDecisions` (ADR-0264 §4, §7).
 *
 * A delivery decision is a person's call a delivery waits on: a
 * clarification, a plan, an acceptance, a takeover or a recovery choice. The
 * Host persists the question on one of the plugin's execution roots before
 * any card shows it, binds it to one revision of its subject, and once a
 * person answers, announces the outcome to the plugin's Bot installation as
 * an event its stage handler waits for. A plugin asks, reads and may open
 * the Host's answer dialog for a person; only a person answers.
 */
import type {
  DeliveryDecisionKind,
  DeliveryDecisionOutcome,
  ExecutionRunInterruptStatus,
} from "../../../types/execution/run"

/** Where the Host announces the answer: an event to one of the plugin's Bot installations. */
export interface PluginDeliveryDecisionNotify {
  installationId: string
  /** Namespaced by the plugin: `<pluginId>.<name>`. */
  eventType: string
  /** The key the waiting stage handler passed to `waitForEvent`. */
  correlationKey: string
}

/** A delivery decision as a plugin sees it. */
export interface PluginDeliveryDecision {
  id: string
  /** The execution root it was asked on. */
  rootId: string
  /** The plugin's key for it. */
  requestKey: string
  kind: DeliveryDecisionKind
  /** What it is about, in the plugin's terms. */
  subject: { kind: string; id: string }
  /** The subject's revision a person decides on. */
  subjectRevision: string
  /** As stored: redacted and cut. */
  title: string
  /**
   * `pending` until a person answers. `approved` for approve, `denied` for
   * revise or reject (`outcome` says which), `expired` when a newer revision
   * of the subject retired it.
   */
  status: ExecutionRunInterruptStatus
  /** When it becomes overdue. It stays pending past it; nobody answers for a person. */
  dueAt: number
  overdue: boolean
  createdAt: number
  notify?: PluginDeliveryDecisionNotify
  outcome?: {
    outcome: DeliveryDecisionOutcome
    /** A revise answer's text, redacted. */
    text?: string
    at: number
    /** The Host handed the outcome to `notify`'s installation. */
    notified: boolean
  }
  /**
   * An approved acceptance whose issue or pull request then received a
   * person's opinion no longer authorizes anything, and the Host asks the
   * person again. This is that newer question: once `approved`, this decision
   * counts again under its own id; `denied` carries the person's answer.
   */
  renewal?: {
    decisionId: string
    status: ExecutionRunInterruptStatus
    outcome?: { outcome: DeliveryDecisionOutcome; text?: string; at: number }
  }
}

export interface PluginDeliveryDecisionRequestInput {
  /** One of this plugin's execution roots. */
  rootId: string
  /** The same key asks the same question; a different question under it throws. */
  requestKey: string
  kind: DeliveryDecisionKind
  subject: { kind: string; id: string }
  subjectRevision: string
  title: string
  /** When it becomes overdue. Default: two days from now. */
  dueAt?: number
  notify?: PluginDeliveryDecisionNotify
}

export type PluginDeliveryDecisionRequestResult =
  /**
   * `exists` when the key already asked this question. Asking about the same
   * subject at a new revision retires the pending question about the old one.
   */
  | { outcome: "requested" | "exists"; decision: PluginDeliveryDecision }
  /** The root has ended; nothing waits on a decision any more. */
  | { outcome: "refused"; reason: "terminal" }

export type PluginDeliveryDecisionOpenResult =
  | { opened: true }
  | {
      opened: false
      /**
       * `not_found`: the key asked nothing on that root. `answered`: it is no
       * longer pending. `no_surface`: nothing here can show it (a headless
       * Host); a person answers it where the Host shows its decisions.
       */
      reason: "not_found" | "answered" | "no_surface"
    }

export interface PluginDeliveryDecisionsAPI {
  request(input: PluginDeliveryDecisionRequestInput): Promise<PluginDeliveryDecisionRequestResult>
  /** `null` when the key asked nothing on that root. */
  get(rootId: string, requestKey: string): Promise<PluginDeliveryDecision | null>
  /** The root's decisions, newest first. */
  list(rootId: string): Promise<PluginDeliveryDecision[]>
  /**
   * Show a person a pending decision in the Host's own answer dialog, for a
   * click in the plugin's view. The plugin learns the answer the usual way
   * (its `notify` event, or `get`); the dialog answers as the person.
   */
  open(rootId: string, requestKey: string): Promise<PluginDeliveryDecisionOpenResult>
  /**
   * Explicitly retire a still-pending decision when the stage moves away
   * from its subject without issuing a replacement of the same kind/subject.
   * Returns `true` when a pending decision was expired.
   */
  expire?(rootId: string, requestKey: string): Promise<boolean>
}
