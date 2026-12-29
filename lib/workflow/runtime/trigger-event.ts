import type { TriggerEvent } from "@cognia/plugin-contract/types/workflow/visual"

/**
 * Type predicate for the raw event payload. Validates the minimum shape
 * the orchestrator needs before invoking; strict-checking belongs in zod
 * land and isn't worth the bundle weight here.
 */
export function isTriggerEvent(value: unknown): value is TriggerEvent {
  if (!value || typeof value !== "object") return false
  const v = value as Record<string, unknown>
  return (
    typeof v.workflowId === "string" &&
    typeof v.kind === "string" &&
    typeof v.originAt === "number" &&
    (v.triggerId === undefined || typeof v.triggerId === "string") &&
    (v.occurrenceKey === undefined || typeof v.occurrenceKey === "string")
  )
}
