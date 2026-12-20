"use client"

/**
 * ACP-aware Tool Approval Dialog.
 *
 * This is the external-agent variant: it accepts an `AcpPermissionRequest`
 * shape (raw input + ACP option list) and emits decisions back to the
 * external-agent manager via `onApprove` / `onDeny` / `onSelectOption`.
 *
 * The Claude-SDK approval dialog (`components/chat/tool-approval-dialog.tsx`)
 * is intentionally kept separate — it handles the in-process Claude tool
 * approval flow with `PendingApproval` / `ApprovalDecision` types.
 */

import { useState } from "react"
import { useTranslations } from "next-intl"
import { ShieldAlert, ShieldCheck, AlertTriangle, MessageCircleQuestion, Timer } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { CodeBlock } from "@/components/ai-elements/code-block"
import { CHAT_CODE_BLOCK_THEMES } from "@/lib/shiki/chat-code-themes"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import {
  DECISION_DIALOG_CONTENT_CLASS,
  DecisionCallout,
  DecisionDialogBody,
  DecisionDialogFooter,
  DecisionDialogHeader,
  DecisionPill,
  DecisionSurfaceBox,
  type DecisionTone,
} from "@/components/shared/decision-dialog-shell"
import { cn } from "@/lib/utils"
import type { AcpPermissionOption } from "@cognia/plugin-contract/types/agent/external-agent"

/** One interactive question shared by Codex and OpenCode agent requests. */
export interface ToolApprovalUserInputQuestion {
  id: string
  header?: string
  question: string
  options?: Array<{ label: string; description?: string }> | null
  isOther?: boolean
  isSecret?: boolean
  multiple?: boolean
  required?: boolean
}

export interface ToolApprovalRequest {
  id: string
  toolName: string
  toolDescription: string
  args: Record<string, unknown>
  riskLevel: "low" | "medium" | "high"
  requiresHumanApproval?: boolean
  /** ACP permission options (if provided by the external agent). */
  acpOptions?: AcpPermissionOption[]
  /**
   * Interactive question payload — when present the dialog renders question
   * mode (per-question choices + free text) instead of the approve/deny pair.
   */
  userInput?: {
    questions: ToolApprovalUserInputQuestion[]
    autoResolutionMs?: number
  }
}

interface ToolApprovalDialogProps {
  request: ToolApprovalRequest | null
  open: boolean
  onOpenChange: (open: boolean) => void
  onApprove: (id: string, alwaysAllow?: boolean) => void
  onDeny: (id: string) => void
  /** Callback for ACP option selection. */
  onSelectOption?: (id: string, optionId: string) => void
  /** Callback for interactive question answers (question id → answers). */
  onSubmitAnswers?: (id: string, answers: Record<string, string[]>) => void
}

/** RadioGroup sentinel for the free-form "other" choice. */
const OTHER_SENTINEL = "__other__"

const riskConfig: Record<
  ToolApprovalRequest["riskLevel"],
  { icon: typeof ShieldCheck; tone: DecisionTone; labelKey: "riskLow" | "riskMedium" | "riskHigh" }
> = {
  low: { icon: ShieldCheck, tone: "success", labelKey: "riskLow" },
  medium: { icon: AlertTriangle, tone: "warning", labelKey: "riskMedium" },
  high: { icon: ShieldAlert, tone: "danger", labelKey: "riskHigh" },
}

export function ToolApprovalDialog({
  request,
  open,
  onOpenChange,
  onApprove,
  onDeny,
  onSelectOption,
  onSubmitAnswers,
}: ToolApprovalDialogProps) {
  const t = useTranslations("tools")
  const tUserInput = useTranslations("externalAgent.userInput")
  const [alwaysAllow, setAlwaysAllow] = useState(false)
  // Guard against a double-response: this dialog gates a security-sensitive
  // permission, and `onApprove`/`onDeny` are async in the manager, so a second
  // click before the dialog tears down would fire two responses for one request.
  // Derived (not effect-reset) so a new request id automatically re-enables.
  const [submittedId, setSubmittedId] = useState<string | null>(null)
  // Question-mode state: per-question selected option / free-typed text, keyed
  // by `${requestId}:${questionId}` so a new request never inherits answers.
  const [selectedAnswers, setSelectedAnswers] = useState<Record<string, string>>({})
  const [selectedMultipleAnswers, setSelectedMultipleAnswers] = useState<Record<string, string[]>>(
    {}
  )
  const [otherAnswers, setOtherAnswers] = useState<Record<string, string>>({})

  if (!request) return null

  const risk = riskConfig[request.riskLevel]
  const RiskIcon = risk.icon
  const acpOptions = request.requiresHumanApproval
    ? request.acpOptions?.filter(
        (option) => option.kind === "allow_once" || option.kind === "reject_once"
      )
    : request.acpOptions
  const hasAcpOptions = !!acpOptions?.length
  const questions = request.userInput?.questions ?? []
  const isQuestionMode = questions.length > 0
  const submitting = submittedId === request.id

  const answerKey = (questionId: string) => `${request.id}:${questionId}`

  const handleApprove = () => {
    if (submitting) return
    setSubmittedId(request.id)
    onApprove(request.id, !request.requiresHumanApproval && alwaysAllow)
    setAlwaysAllow(false)
  }

  const handleDeny = () => {
    if (submitting) return
    setSubmittedId(request.id)
    onDeny(request.id)
    setAlwaysAllow(false)
  }

  const handleOptionSelect = (optionId: string) => {
    if (submitting) return
    setSubmittedId(request.id)
    onSelectOption?.(request.id, optionId)
    setAlwaysAllow(false)
  }

  const handleSubmitAnswers = () => {
    if (submitting) return
    const answers: Record<string, string[]> = {}
    for (const question of questions) {
      if (question.multiple) {
        const selected = selectedMultipleAnswers[answerKey(question.id)] ?? []
        const typed = otherAnswers[answerKey(question.id)]?.trim()
        answers[question.id] = typed ? [...selected, typed] : selected
        continue
      }
      const selected = selectedAnswers[answerKey(question.id)]
      const typed = otherAnswers[answerKey(question.id)]?.trim()
      if (selected && selected !== OTHER_SENTINEL) {
        answers[question.id] = [selected]
      } else if (typed) {
        answers[question.id] = [typed]
      } else {
        answers[question.id] = []
      }
    }
    setSubmittedId(request.id)
    onSubmitAnswers?.(request.id, answers)
  }

  const answeredAll = questions.every((question) => {
    if (question.required === false) return true
    if (question.multiple) {
      return (
        (selectedMultipleAnswers[answerKey(question.id)]?.length ?? 0) > 0 ||
        !!otherAnswers[answerKey(question.id)]?.trim()
      )
    }
    const selected = selectedAnswers[answerKey(question.id)]
    if (selected && selected !== OTHER_SENTINEL) return true
    return !!otherAnswers[answerKey(question.id)]?.trim()
  })

  if (isQuestionMode) {
    return (
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent
          className={cn(DECISION_DIALOG_CONTENT_CLASS, "sm:max-w-lg")}
          data-testid="user-input-dialog"
        >
          <DecisionDialogHeader
            tone="info"
            icon={<MessageCircleQuestion />}
            badge={
              typeof request.userInput?.autoResolutionMs === "number" ? (
                <DecisionPill tone="warning" data-testid="user-input-auto-resolve">
                  <Timer className="size-3" aria-hidden="true" />
                  {tUserInput("autoResolveIn", {
                    seconds: Math.ceil(request.userInput.autoResolutionMs / 1000),
                  })}
                </DecisionPill>
              ) : null
            }
          >
            <DialogTitle className="text-[15px] leading-snug font-semibold">
              {tUserInput("title")}
            </DialogTitle>
            <DialogDescription className="text-[12.5px] leading-relaxed">
              {tUserInput("description")}
            </DialogDescription>
          </DecisionDialogHeader>

          <DecisionDialogBody className="space-y-4">
            {questions.map((question) => {
              const key = answerKey(question.id)
              const hasOptions = !!question.options && question.options.length > 0
              const selected = selectedAnswers[key] ?? ""
              const selectedMultiple = selectedMultipleAnswers[key] ?? []
              const showOtherInput =
                !hasOptions ||
                (question.multiple ? question.isOther === true : selected === OTHER_SENTINEL)
              return (
                <div key={question.id} className="space-y-2" data-testid="user-input-question">
                  {question.header && (
                    <p className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                      {question.header}
                    </p>
                  )}
                  <p className="text-sm font-medium">{question.question}</p>
                  {hasOptions && question.multiple && (
                    <div className="space-y-1.5">
                      {question.options!.map((option) => {
                        const checked = selectedMultiple.includes(option.label)
                        return (
                          <div
                            key={option.label}
                            className={cn(
                              "flex items-start gap-2.5 rounded-lg bg-muted/70 px-3 py-2 transition-colors",
                              checked && "bg-popover ring-1 ring-foreground/25"
                            )}
                          >
                            <Checkbox
                              checked={checked}
                              id={`${key}:${option.label}`}
                              className="mt-0.5"
                              onCheckedChange={(value) =>
                                setSelectedMultipleAnswers((prev) => ({
                                  ...prev,
                                  [key]: value
                                    ? (prev[key] ?? []).includes(option.label)
                                      ? (prev[key] ?? [])
                                      : [...(prev[key] ?? []), option.label]
                                    : (prev[key] ?? []).filter((label) => label !== option.label),
                                }))
                              }
                            />
                            <Label
                              htmlFor={`${key}:${option.label}`}
                              className="flex-1 cursor-pointer flex-col items-start gap-0.5 font-normal"
                            >
                              <span className="font-medium">{option.label}</span>
                              {option.description && (
                                <span className="block text-xs text-muted-foreground">
                                  {option.description}
                                </span>
                              )}
                            </Label>
                          </div>
                        )
                      })}
                    </div>
                  )}
                  {hasOptions && !question.multiple && (
                    <RadioGroup
                      className="gap-1.5"
                      value={selected}
                      onValueChange={(value) =>
                        setSelectedAnswers((prev) => ({ ...prev, [key]: value }))
                      }
                    >
                      {question.options!.map((option) => {
                        const active = selected === option.label
                        return (
                          <div
                            key={option.label}
                            className={cn(
                              "flex items-start gap-2.5 rounded-lg bg-muted/70 px-3 py-2 transition-colors",
                              active && "bg-popover ring-1 ring-foreground/25"
                            )}
                          >
                            <RadioGroupItem
                              value={option.label}
                              id={`${key}:${option.label}`}
                              className="mt-0.5"
                            />
                            <Label
                              htmlFor={`${key}:${option.label}`}
                              className="flex-1 cursor-pointer flex-col items-start gap-0.5 font-normal"
                            >
                              <span className="font-medium">{option.label}</span>
                              {option.description && (
                                <span className="block text-xs text-muted-foreground">
                                  {option.description}
                                </span>
                              )}
                            </Label>
                          </div>
                        )
                      })}
                      {question.isOther && (
                        <div
                          className={cn(
                            "flex items-start gap-2.5 rounded-lg bg-muted/70 px-3 py-2 transition-colors",
                            selected === OTHER_SENTINEL && "bg-popover ring-1 ring-foreground/25"
                          )}
                        >
                          <RadioGroupItem
                            value={OTHER_SENTINEL}
                            id={`${key}:${OTHER_SENTINEL}`}
                            className="mt-0.5"
                          />
                          <Label
                            htmlFor={`${key}:${OTHER_SENTINEL}`}
                            className="flex-1 cursor-pointer font-normal text-muted-foreground"
                          >
                            {tUserInput("other")}
                          </Label>
                        </div>
                      )}
                    </RadioGroup>
                  )}
                  {showOtherInput && (
                    <Input
                      type={question.isSecret ? "password" : "text"}
                      value={otherAnswers[key] ?? ""}
                      onChange={(e) =>
                        setOtherAnswers((prev) => ({ ...prev, [key]: e.target.value }))
                      }
                      placeholder={tUserInput("otherPlaceholder")}
                      data-testid="user-input-other"
                    />
                  )}
                </div>
              )
            })}
          </DecisionDialogBody>

          <DecisionDialogFooter>
            <Button variant="ghost" onClick={handleDeny} disabled={submitting}>
              {tUserInput("skip")}
            </Button>
            <Button
              onClick={handleSubmitAnswers}
              disabled={submitting || !answeredAll}
              data-testid="user-input-submit"
            >
              {tUserInput("submit")}
            </Button>
          </DecisionDialogFooter>
        </DialogContent>
      </Dialog>
    )
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className={cn(DECISION_DIALOG_CONTENT_CLASS, "sm:max-w-lg")}>
        <DecisionDialogHeader
          tone={risk.tone}
          icon={<RiskIcon />}
          badge={
            <DecisionPill tone={risk.tone}>
              <RiskIcon className="size-3" aria-hidden="true" />
              {t(risk.labelKey)}
            </DecisionPill>
          }
          meta={<DecisionPill mono>{request.toolName}</DecisionPill>}
        >
          <DialogTitle className="text-[15px] leading-snug font-semibold">
            {t("approvalRequired")}
          </DialogTitle>
          <DialogDescription className="text-[12.5px] leading-relaxed">
            {request.toolDescription || t("approvalDescription")}
          </DialogDescription>
        </DecisionDialogHeader>

        <DecisionDialogBody>
          <DecisionSurfaceBox label={t("parameters")}>
            <div className="p-2">
              <CodeBlock
                code={JSON.stringify(request.args, null, 2)}
                language="json"
                themes={CHAT_CODE_BLOCK_THEMES}
              />
            </div>
          </DecisionSurfaceBox>

          {request.requiresHumanApproval && (
            <DecisionCallout tone="warning">{t("humanApprovalRequired")}</DecisionCallout>
          )}
          {request.riskLevel === "low" && !request.requiresHumanApproval && (
            <label
              htmlFor="always-allow"
              className="flex cursor-pointer items-center gap-2 rounded-lg bg-muted/70 px-3 py-2 text-xs text-muted-foreground"
            >
              <Checkbox
                id="always-allow"
                checked={alwaysAllow}
                onCheckedChange={(checked) => setAlwaysAllow(checked === true)}
              />
              <span>{t("alwaysAllowTool")}</span>
            </label>
          )}
        </DecisionDialogBody>

        <DecisionDialogFooter
          leading={
            hasAcpOptions ? (
              <Button variant="ghost" size="sm" onClick={handleDeny} disabled={submitting}>
                {t("cancel")}
              </Button>
            ) : undefined
          }
        >
          {hasAcpOptions ? (
            acpOptions!.map((option) => (
              <Button
                key={option.optionId}
                variant={option.isDefault ? "default" : "outline"}
                onClick={() => handleOptionSelect(option.optionId)}
                title={option.description}
                disabled={submitting}
              >
                {option.name}
              </Button>
            ))
          ) : (
            <>
              <Button
                variant="outline"
                className="text-destructive hover:text-destructive"
                onClick={handleDeny}
                disabled={submitting}
              >
                {t("deny")}
              </Button>
              <Button onClick={handleApprove} disabled={submitting}>
                {t("approve")}
              </Button>
            </>
          )}
        </DecisionDialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export default ToolApprovalDialog
