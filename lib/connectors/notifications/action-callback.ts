/**
 * Handle a click on a Notification Center card that was pushed into a chat.
 *
 * The bus routes a `notification_action` binding here (`../bus.ts`). Mirrors
 * `lib/issues/im/callback-handler.ts`: the press is applied directly
 * and answered without a model turn, because the record already says what each
 * button does.
 *
 * ## Why the payload carries only identifiers
 *
 * A card is persisted on the platform and can be pressed long after it was
 * sent. Baking the `command` and its `args` into the button would let a stale
 * card run work the record no longer offers, so the payload names the record
 * and the action, including its revision when a later delivery can replace it.
 * The command is read back off the centre row at click
 * time. A record whose action has since been removed resolves to nothing and
 * is audited rather than guessed at.
 */

import { appendAudit } from "../audit"
import type { NotificationActionPayload } from "@/lib/notifications/im-card"
import { dispatchNotificationCommand } from "@/lib/notifications/action-registry"
import { getNotification } from "@/lib/db/notifications"

export interface NotificationActionCallbackInput {
  binding: { bindingPayload?: unknown }
  adapterId: string
  conversationKey?: string
  /** Optional form values submitted alongside a Card 2.0 form button (e.g. feedback, resumeMode). */
  formPayload?: Record<string, unknown>
  /** Optional hook notified when a structured notification card settles cleanly. */
  onSettled?: (outcome: NotificationActionCallbackOutcome) => void | Promise<void>
  /** Optional hook notified when a structured notification command fails terminally. */
  onFailed?: (outcome: NotificationActionCallbackOutcome) => void | Promise<void>
}

export interface NotificationActionCallbackOutcome {
  applied: boolean
  cardKind?: string
  actionId?: string
  title?: string
  feedback?: string
}

function readPayload(value: unknown): NotificationActionPayload | undefined {
  if (typeof value !== "object" || value === null) return undefined
  const { notificationId, actionId, actionRevision } = value as Record<string, unknown>
  if (typeof notificationId !== "string" || typeof actionId !== "string") return undefined
  if (actionRevision !== undefined && typeof actionRevision !== "string") return undefined
  return { notificationId, actionId, actionRevision }
}

function extractSafeFormArgs(
  formPayload?: Record<string, unknown>,
  cardKind?: string
): Record<string, unknown> {
  if (!formPayload || typeof formPayload !== "object") return {}
  const out: Record<string, unknown> = {}
  if (typeof formPayload.feedback === "string" && formPayload.feedback.trim()) {
    out.feedback = formPayload.feedback.trim().slice(0, 500)
  }
  if (
    cardKind === "agent_plan_approval" &&
    (formPayload.resumeMode === "acceptEdits" ||
      formPayload.resumeMode === "default" ||
      formPayload.resumeMode === "auto")
  ) {
    out.resumeMode = formPayload.resumeMode
  }
  return out
}

/**
 * Returns true when the press was applied. A false return means the payload
 * was unreadable or the card referenced a record or action that no longer
 * exists; the second is audited here.
 */
export async function handleNotificationActionCallback(
  input: NotificationActionCallbackInput
): Promise<boolean> {
  const result = await applyNotificationActionCallback(input)
  if (result.applied && input.onSettled) {
    await input.onSettled(result)
  } else if (!result.applied && result.cardKind && input.onFailed) {
    await input.onFailed(result)
  }
  return result.applied
}

export async function applyNotificationActionCallback(
  input: NotificationActionCallbackInput
): Promise<NotificationActionCallbackOutcome> {
  const payload = readPayload(input.binding.bindingPayload)
  if (!payload) return { applied: false }

  const record = await getNotification(payload.notificationId).catch(() => undefined)
  const action = record?.actions?.find(
    (a) =>
      a.id === payload.actionId &&
      (record.meta?.cardKind !== "scheduler_event" ||
        a.args?.actionRevision === payload.actionRevision)
  )
  if (!action) {
    await appendAudit({
      adapterId: input.adapterId,
      kind: "adapter.error",
      at: Date.now(),
      conversationKey: input.conversationKey,
      reason: record ? "notification_action_missing" : "notification_missing",
      fields: { notificationId: payload.notificationId, actionId: payload.actionId },
    }).catch(() => undefined)
    return { applied: false }
  }

  const cardKind = typeof record?.meta?.cardKind === "string" ? record.meta.cardKind : undefined
  const formArgs = extractSafeFormArgs(input.formPayload, cardKind)
  // Trusted persisted `action.args` always take precedence over user-submitted form fields.
  const mergedArgs =
    Object.keys(formArgs).length > 0 ? { ...formArgs, ...(action.args ?? {}) } : action.args

  const outcome = await dispatchNotificationCommand({
    notificationId: payload.notificationId,
    command: action.command,
    args: mergedArgs,
  })
  if (outcome && outcome.ok === false) {
    await appendAudit({
      adapterId: input.adapterId,
      kind: "adapter.error",
      at: Date.now(),
      conversationKey: input.conversationKey,
      reason: "notification_action_failed",
      fields: {
        notificationId: payload.notificationId,
        actionId: payload.actionId,
        ...(outcome.error ? { error: outcome.error } : {}),
      },
    }).catch(() => undefined)
    return {
      applied: false,
      ...(cardKind ? { cardKind } : {}),
      actionId: payload.actionId,
    }
  }
  return {
    applied: true,
    ...(cardKind ? { cardKind } : {}),
    actionId: payload.actionId,
    ...(record?.title ? { title: record.title } : {}),
    ...(typeof formArgs.feedback === "string" ? { feedback: formArgs.feedback } : {}),
  }
}
