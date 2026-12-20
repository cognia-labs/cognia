"use client"

// Fallback modal for `ask_user` prompts when the asking session does not
// currently have a mounted `SessionDecisionDock` in an open chat pane (e.g.
// user navigated to `/settings` or the prompt has no `sessionId`).
//
// The schema adapter (`toAskUserElicitationRequest`, `readAskUserAnswer`) is
// exported so `SessionDecisionDock` renders the exact same `ElicitationForm`
// without duplicating a single rule.

import { useMemo, useState } from "react"
import { useTranslations } from "next-intl"
import { MessageCircleQuestion } from "lucide-react"

import { useAskUserStore } from "@/stores/agent/ask-user-store"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import {
  ElicitationForm,
  initialElicitationValues,
  type ElicitationValues,
} from "@/components/chat/decisions/elicitation-form"
import {
  DECISION_DIALOG_CONTENT_CLASS,
  DecisionDialogBody,
  DecisionDialogFooter,
  DecisionDialogHeader,
  DecisionPill,
} from "@/components/shared/decision-dialog-shell"
import { cn } from "@/lib/utils"
import type { AskUserRequest } from "@/lib/ai/agent/execution/ask-user-tool"
import type {
  AcpElicitationPropertySchema,
  AcpElicitationRequest,
} from "@cognia/plugin-contract/types/agent/external-agent"

/** Field key for the choices, and for the free-text box. Stable so the answer
 *  can be read back out of the form's value map. */
const CHOICE_FIELD = "choice"
const TEXT_FIELD = "text"

/**
 * Describe an `ask_user` prompt as an elicitation schema.
 *
 * `multiSelect` becomes an array field (rendered as checkboxes), a single
 * choice becomes an enum (radios), and `allowText` adds a multiline field.
 * Nothing is marked required: `ask_user` accepts either a choice or text, which
 * per-field `required` cannot express — the caller enforces the rule below.
 */
export function toAskUserElicitationRequest(
  id: string,
  request: AskUserRequest,
  textLabel: string
): AcpElicitationRequest {
  const properties: Record<string, AcpElicitationPropertySchema> = {}
  if (request.options.length > 0) {
    const oneOf = request.options.map((option) => ({ const: option.value, title: option.label }))
    properties[CHOICE_FIELD] = request.multiSelect
      ? { type: "array", items: { type: "string", oneOf } }
      : { type: "string", oneOf }
  }
  if (request.allowText) {
    // `title` is the visible label and `description` the placeholder, so the
    // free-text box stays reachable by name instead of only by placeholder.
    properties[TEXT_FIELD] = {
      type: "string",
      format: "multiline",
      title: textLabel,
      description: textLabel,
    }
  }
  return {
    id,
    mode: "form",
    message: request.question,
    requestedSchema: { type: "object", properties, required: [] },
    raw: {},
  }
}

export function readAskUserAnswer(values: ElicitationValues): {
  selected: string[]
  text: string
} {
  const choice = values[CHOICE_FIELD]
  const selected = Array.isArray(choice)
    ? choice.filter((value): value is string => typeof value === "string")
    : typeof choice === "string" && choice
      ? [choice]
      : []
  const text = typeof values[TEXT_FIELD] === "string" ? (values[TEXT_FIELD] as string) : ""
  return { selected, text }
}

export function AskUserDialog() {
  const t = useTranslations("chat.askUser")
  const active = useAskUserStore((s) => s.active)
  const queue = useAskUserStore((s) => s.queue)
  const dockedSessions = useAskUserStore((s) => s.dockedSessions)
  const resolveRequest = useAskUserStore((s) => s.resolveRequest)

  // Pick the first prompt NOT currently claimed by a mounted chat pane's
  // SessionDecisionDock, so an unmounted/background session's prompt is never
  // head-of-line blocked behind a docked session's active ask.
  const unclaimed = useMemo(() => {
    const all = active ? [active, ...queue] : queue
    return all.filter((item) => !(item.sessionId && (dockedSessions[item.sessionId] ?? 0) > 0))
  }, [active, queue, dockedSessions])
  const target = unclaimed[0] ?? null
  const queuedCount = Math.max(0, unclaimed.length - 1)

  const targetId = target?.id
  const request = target?.request
  const textLabel = t("textPlaceholder")
  const elicitation = useMemo(
    () => (request && targetId ? toAskUserElicitationRequest(targetId, request, textLabel) : null),
    [targetId, request, textLabel]
  )
  const [values, setValues] = useState<ElicitationValues>({})

  // Reset the form whenever a new prompt becomes active — the render-time
  // derived-state-reset pattern (setState-in-effect is disallowed here).
  const [prevTargetId, setPrevTargetId] = useState(targetId)
  if (targetId !== prevTargetId) {
    setPrevTargetId(targetId)
    setValues(
      elicitation ? initialElicitationValues(elicitation.requestedSchema?.properties ?? {}) : {}
    )
  }

  if (!target || !request || !elicitation) return null

  const { selected, text } = readAskUserAnswer(values)
  // `ask_user` is answered by EITHER a choice or text, so completeness is a
  // rule about the prompt as a whole rather than about any one field.
  const canSubmit = selected.length > 0 || (request.allowText && text.trim().length > 0)

  const submit = () => {
    if (!canSubmit) return
    resolveRequest(target.id, { selected, text, cancelled: false })
  }

  const dismiss = () => resolveRequest(target.id, { selected: [], text: "", cancelled: true })

  return (
    <Dialog open onOpenChange={(open) => !open && dismiss()}>
      <DialogContent
        className={cn(DECISION_DIALOG_CONTENT_CLASS, "sm:max-w-md")}
        data-testid="ask-user-dialog"
        // ⌘/Ctrl+Enter submits from anywhere in the dialog (incl. the textarea).
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
            e.preventDefault()
            submit()
          }
        }}
      >
        <DecisionDialogHeader
          tone="info"
          icon={<MessageCircleQuestion />}
          badge={
            queuedCount > 0 ? (
              <DecisionPill>{t("queued", { count: queuedCount })}</DecisionPill>
            ) : null
          }
        >
          <DialogTitle className="text-[15px] leading-snug font-semibold">{t("title")}</DialogTitle>
          <DialogDescription className="whitespace-pre-wrap text-[12.5px] leading-relaxed">
            {request.question}
          </DialogDescription>
        </DecisionDialogHeader>

        <DecisionDialogBody>
          {request.multiSelect && <p className="text-xs text-muted-foreground">{t("multiHint")}</p>}
          <ElicitationForm request={elicitation} values={values} onValuesChange={setValues} />
        </DecisionDialogBody>

        <DecisionDialogFooter
          leading={<span className="text-xs text-muted-foreground">{t("submitHint")}</span>}
        >
          <Button variant="ghost" onClick={dismiss}>
            {t("dismiss")}
          </Button>
          <Button onClick={submit} disabled={!canSubmit}>
            {t("submit")}
          </Button>
        </DecisionDialogFooter>
      </DialogContent>
    </Dialog>
  )
}
