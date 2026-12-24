import type { useTranslations } from "next-intl"

import type { ExecutionRunInterrupt } from "@cognia/plugin-contract/types/execution/run"

/** The kinds of Router + Fusion approval the cockpit has words for. */
const FUSION_APPROVAL_KINDS = new Set(["scope_expansion", "workspace_apply"])

/**
 * What an interrupt is called wherever one is listed.
 *
 * An interrupt's `title` is a closed-vocabulary code its producer chose (a
 * tool name, a Squad review kind), stored untranslated so every surface —
 * cockpit, IM card, island — reads the same thing. A Squad review names its
 * kind, so it is called what its form is called. A Router + Fusion approval
 * stores its approval kind there; the cockpit translates it, and names it a
 * Router + Fusion approval for a kind this build has no words for.
 */
export function interruptTitleOf(
  interrupt: Pick<ExecutionRunInterrupt, "type" | "title" | "subject" | "reviewKind">,
  t: ReturnType<typeof useTranslations<"agentRuns">>
): string {
  if (interrupt.reviewKind) return t(`review.kinds.${interrupt.reviewKind}.title`)
  if (interrupt.type !== "fusion_approval") return interrupt.title
  const kind =
    typeof interrupt.subject?.kind === "string" ? interrupt.subject.kind : interrupt.title
  return FUSION_APPROVAL_KINDS.has(kind)
    ? t(`approvals.fusionApproval.${kind}`)
    : t("approvals.fusionApproval.other")
}
