/**
 * Who an integration event reaches.
 *
 * Everything here only reads: nothing is stored, claimed or dispatched.
 * `events.ts` takes the targets of a first dispatch from these functions, so a
 * preview of an event names the recipients the event would really get, and why
 * the others do not.
 */

import type {
  IntegrationEventEnvelope,
  IntegrationInboxProjectionDef,
  IntegrationSubscription,
} from "@cognia/plugin-contract/types/plugin/plugin-integration"
import type { IntegrationBinding } from "@cognia/plugin-contract/types/integrations/binding"
import { getIntegrationAccount, listIntegrationSubscriptions } from "@/lib/db/integrations"
import { integrationDigest, type IntegrationEventRow } from "@/lib/db/integration-types"
import {
  ensureTriggerSubscriptions,
  explainTriggerMatches,
  type SubscribedTrigger,
  type TriggerMatchExplanation,
} from "@/lib/workflow/runtime/trigger-subscriptions"
import type {
  BotEventRecipients,
  DispatchIntegrationEventToBotsOptions,
} from "@/lib/bot/sources/integration-event"
import { getRegisteredIntegration } from "./registry"
import { subscriptionBlock } from "./subscription-state"

/** The envelope as the plugin published it, without host-local bookkeeping. */
export function integrationEventEnvelope(row: IntegrationEventRow): IntegrationEventEnvelope {
  const {
    eventId,
    projectionSteps: _steps,
    projectionState: _state,
    projectionDueAt: _due,
    projectionAttempts: _attempts,
    projectionClaim: _claim,
    ...envelope
  } = row
  return { ...envelope, id: eventId }
}

/** The subscription takes the event's type and resource. */
function covers(subscription: IntegrationSubscription, event: IntegrationEventEnvelope): boolean {
  if (!subscription.eventTypes.includes(event.eventType)) return false
  if (subscription.resourceKind && event.resource?.kind !== subscription.resourceKind) return false
  // A person types the resource; services ignore the case of its name.
  if (
    subscription.resourceId &&
    event.resource?.id.toLowerCase() !== subscription.resourceId.toLowerCase()
  )
    return false
  return true
}

export async function resolveCoveringSubscriptions(
  event: IntegrationEventEnvelope
): Promise<IntegrationSubscription[]> {
  const account = await getIntegrationAccount(event.pluginId, event.accountId)
  const subscriptions = await listIntegrationSubscriptions(event.pluginId, event.accountId)
  return subscriptions.filter(
    (subscription) => !subscriptionBlock(subscription, account) && covers(subscription, event)
  )
}

export interface ResolvedWorkflowTargets {
  targets: SubscribedTrigger[]
  /** The published integration triggers that do not take the event. */
  refused: TriggerMatchExplanation[]
}

/**
 * The published workflow triggers the event starts. Rejects while the index of
 * published workflows cannot be read, so "nobody" always means nobody.
 */
export async function resolveWorkflowTargets(
  event: IntegrationEventEnvelope
): Promise<ResolvedWorkflowTargets> {
  await ensureTriggerSubscriptions()
  const explained = explainTriggerMatches("trigger.integration.event", {
    pluginId: event.pluginId,
    integrationId: event.integrationId,
    integrationAccountId: event.accountId,
    eventType: event.eventType,
    resourceKind: event.resource?.kind,
    resourceId: event.resource?.id,
  })
  return {
    targets: explained.filter((entry) => !entry.mismatch).map((entry) => entry.trigger),
    refused: explained.filter((entry) => entry.mismatch),
  }
}

export async function resolveBotTargets(
  event: IntegrationEventEnvelope,
  options: DispatchIntegrationEventToBotsOptions = {}
): Promise<BotEventRecipients> {
  const { resolveIntegrationEventBots } = await import("@/lib/bot/sources/integration-event")
  return resolveIntegrationEventBots(event, options)
}

/** Whether the event makes the issue board refresh its repository. */
export async function refreshesIssueBoard(event: IntegrationEventEnvelope): Promise<boolean> {
  const { GithubEventIssueRefresher } = await import("@/lib/issues/github-event-refresh")
  return GithubEventIssueRefresher.relevant(event)
}

/** Why the event starts or joins no inbox conversation. */
export type InboxRefusalReason =
  /** No subscription of the account that takes events covers this one. */
  | "no-subscription"
  /** The subscription does not deliver to the inbox. */
  | "no-view"
  /** The integration no longer declares the view the subscription names. */
  | "view-missing"
  /** The view does not take this event type. */
  | "view-event-type"
  /** The event lacks the thread, title or text the view reads. */
  | "missing-fields"

export interface InboxRefusal {
  reason: InboxRefusalReason
  subscriptionId?: string
  projectionId?: string
}

/** What one subscription puts into the inbox, and in which conversation. */
export interface ResolvedInboxTarget {
  subscriptionId: string
  /** The view the subscription names; `binding.projectionId` is the thread's. */
  projectionId: string
  binding: IntegrationBinding
  /** `ChatSession.integrationThreadKey` of the conversation. */
  threadKey: string
  title: string
  text: string
}

export interface ResolvedInboxTargets {
  targets: ResolvedInboxTarget[]
  refused: InboxRefusal[]
}

export async function resolveInboxTargets(
  event: IntegrationEventEnvelope
): Promise<ResolvedInboxTargets> {
  const subscriptions = await resolveCoveringSubscriptions(event)
  if (subscriptions.length === 0) return { targets: [], refused: [{ reason: "no-subscription" }] }
  const views = getRegisteredIntegration(event.pluginId, event.integrationId)?.definition
    .inboxProjections
  const targets: ResolvedInboxTarget[] = []
  const refused: InboxRefusal[] = []
  for (const { id: subscriptionId, inboxProjectionId: projectionId } of subscriptions) {
    if (!projectionId) {
      refused.push({ reason: "no-view", subscriptionId })
      continue
    }
    const view = views?.find((candidate) => candidate.id === projectionId)
    const content = view ? readInboxContent(event, view) : "view-missing"
    if (typeof content === "string") {
      refused.push({ reason: content, subscriptionId, projectionId })
    } else {
      targets.push({ subscriptionId, projectionId, ...content })
    }
  }
  return { targets, refused }
}

function readInboxContent(
  event: IntegrationEventEnvelope,
  view: IntegrationInboxProjectionDef
): Omit<ResolvedInboxTarget, "subscriptionId" | "projectionId"> | InboxRefusalReason {
  if (!view.eventTypes.includes(event.eventType)) return "view-event-type"
  const thread = pointerString(event.payload, view.threadKeyPointer)
  const title = pointerString(event.payload, view.titlePointer)
  const body =
    firstPointerString(event.payload, [...(view.bodyFallbackPointers ?? []), view.bodyPointer]) ??
    title
  if (!thread || !title || !body) return "missing-fields"
  const url = firstPointerString(event.payload, [
    ...(view.urlFallbackPointers ?? []),
    ...(view.urlPointer ? [view.urlPointer] : []),
  ])
  const alias = view.threadAlias
  const binding: IntegrationBinding = {
    pluginId: event.pluginId,
    integrationId: event.integrationId,
    accountId: event.accountId,
    projectionId:
      alias && readJsonPointer(event.payload, alias.whenPointer) != null
        ? alias.projectionId
        : view.id,
    threadKey: thread,
    resourceKind: event.resource?.kind,
    resourceId: event.resource?.id,
  }
  return {
    binding,
    // A thread's own key is only unique inside its resource: two repositories
    // both have a pull request 7.
    threadKey: integrationDigest([
      binding.pluginId,
      binding.integrationId,
      binding.accountId,
      binding.projectionId,
      binding.resourceKind ?? null,
      binding.resourceId ?? null,
      binding.threadKey,
    ]),
    title,
    text: url ? `${body}\n\n${url}` : body,
  }
}

export interface IntegrationEventTargets {
  /** Why nothing is delivered whatever the consumers would take, if so. */
  blocked?: "account-missing" | "account-paused" | "plugin-missing"
  workflow: ResolvedWorkflowTargets
  bots: BotEventRecipients
  issues: { refreshes: boolean }
  inbox: ResolvedInboxTargets
}

/** The targets of the event for every consumer at once, as of now. */
export async function resolveIntegrationEventTargets(
  event: IntegrationEventEnvelope
): Promise<IntegrationEventTargets> {
  const [account, workflow, bots, refreshes, inbox] = await Promise.all([
    getIntegrationAccount(event.pluginId, event.accountId),
    resolveWorkflowTargets(event),
    resolveBotTargets(event),
    refreshesIssueBoard(event),
    resolveInboxTargets(event),
  ])
  const blocked = !account
    ? "account-missing"
    : !account.enabled
      ? "account-paused"
      : !getRegisteredIntegration(event.pluginId, event.integrationId)
        ? "plugin-missing"
        : undefined
  return { ...(blocked ? { blocked } : {}), workflow, bots, issues: { refreshes }, inbox }
}

export function readJsonPointer(value: unknown, pointer: string): unknown {
  if (pointer === "") return value
  if (!pointer.startsWith("/")) return undefined
  let current = value
  for (const raw of pointer.slice(1).split("/")) {
    const key = raw.replaceAll("~1", "/").replaceAll("~0", "~")
    if (!current || typeof current !== "object") return undefined
    current = (current as Record<string, unknown>)[key]
  }
  return current
}

function pointerString(payload: unknown, pointer: string): string | undefined {
  const value = readJsonPointer(payload, pointer)
  if (typeof value === "string") return value
  if (typeof value === "number" || typeof value === "boolean") return String(value)
  return undefined
}

function firstPointerString(payload: unknown, pointers: readonly string[]): string | undefined {
  for (const pointer of pointers) {
    const value = pointerString(payload, pointer)
    if (value) return value
  }
  return undefined
}
