/**
 * The `context` bag the issue plugin slots hand each contribution
 * (`issue.card.badges`, `issue.detail.panel`; see `plugin-points.ts`).
 *
 * Ids and labels only: a plugin reads anything more through `ctx.issues`
 * under its own permissions, so a slot never leaks a description or comment
 * to a plugin that may not read issues.
 */

import type { UnifiedIssueItem } from "@/types/issues/unified"
import type { IssueSlotContext } from "@cognia/plugin-contract/types/plugin/plugin"

export function issueSlotContext(
  item: Pick<UnifiedIssueItem, "sourceId" | "kind" | "identifier" | "status">
): IssueSlotContext {
  return {
    issueId: item.sourceId,
    source: item.kind,
    identifier: item.identifier,
    status: item.status,
  }
}
