"use client"

/**
 * The Windows-only consent to run one external Agent outside Cognia's sandbox.
 *
 * macOS and Linux never reach this: their sandbox is mandatory and there is no
 * consent that relaxes it. Windows has neither Seatbelt nor bubblewrap, so the
 * choice is between refusing local Agents entirely and letting a user opt one
 * specific Agent out — per Agent, never globally, and only for a runtime the
 * catalog marks eligible.
 *
 * Three things this dialog is deliberately strict about:
 *
 *  - the disclosure is unavoidable. There is no "don't show again", and the
 *    confirm button stays disabled until the acknowledgement is ticked;
 *  - it shows exactly what would run — resolved executable path, version, and
 *    the full command line — because consent to "run Codex unsandboxed" is
 *    meaningless if the user cannot see which binary that is;
 *  - it says out loud that the consent breaks the moment any of those change.
 *    The lifecycle service enforces that; saying so here is what makes the
 *    enforcement predictable rather than surprising.
 *
 * @see lib/ai/agent/external/lifecycle/service.ts
 */

import { useState } from "react"
import { useTranslations } from "next-intl"
import { ShieldAlert } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { Label } from "@/components/ui/label"
import {
  DECISION_DIALOG_CONTENT_CLASS,
  DecisionCallout,
  DecisionDialogBody,
  DecisionDialogFooter,
  DecisionDialogHeader,
  DecisionKeyValueList,
  DecisionKeyValueRow,
  DecisionSurfaceBox,
} from "@/components/shared/decision-dialog-shell"

/** Exactly what the user is being asked to approve. */
export interface UnsandboxedLaunchSubject {
  agentName: string
  runtimeId: string
  /** Absolute path of the executable that would run. */
  executablePath: string
  /** Detected version, or undefined when the probe could not read one. */
  runtimeVersion?: string
  /** Full command line, already canonicalized. */
  commandLine: string
}

export interface UnsandboxedConsentDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  subject: UnsandboxedLaunchSubject
  /**
   * Called once the user confirms.
   *
   * A rejection keeps the dialog open rather than propagating: the caller
   * surfaces the message, and an unhandled rejection out of a click handler
   * would take the settings pane with it.
   */
  onConfirm: () => void | Promise<void>
}

export function UnsandboxedConsentDialog({
  open,
  onOpenChange,
  subject,
  onConfirm,
}: UnsandboxedConsentDialogProps) {
  const t = useTranslations("externalAgent.unsandboxed")
  // Keyed to the exact launch subject so swapping executables or closing the
  // dialog programmatically can never leak a previous acknowledgement.
  const subjectKey = `${subject.runtimeId}:${subject.executablePath}:${subject.commandLine}`
  const [acknowledgedForKey, setAcknowledgedForKey] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const acknowledged = open && acknowledgedForKey === subjectKey

  const handleOpenChange = (next: boolean) => {
    // Reset on close so reopening never inherits a previous acknowledgement —
    // consent is per decision, not per session.
    if (!next) {
      setAcknowledgedForKey(null)
      setSubmitting(false)
    }
    onOpenChange(next)
  }

  const handleConfirm = async () => {
    setSubmitting(true)
    try {
      await onConfirm()
      handleOpenChange(false)
    } catch {
      // Granting can legitimately fail — the policy revision moved, the
      // executable changed between opening this dialog and confirming. The
      // dialog stays open so the caller's message lands against the decision
      // it belongs to, and the acknowledgement stays ticked so the user is not
      // made to read the disclosure twice for one attempt.
      setSubmitting(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className={DECISION_DIALOG_CONTENT_CLASS}>
        <DecisionDialogHeader tone="danger" icon={<ShieldAlert />}>
          <DialogTitle className="text-[15px] leading-snug font-semibold">{t("title")}</DialogTitle>
          <DialogDescription className="text-[12.5px] leading-relaxed">
            {t("description", { agent: subject.agentName })}
          </DialogDescription>
        </DecisionDialogHeader>

        <DecisionDialogBody>
          <DecisionCallout tone="danger">{t("risk")}</DecisionCallout>

          <DecisionSurfaceBox>
            <DecisionKeyValueList>
              <DecisionKeyValueRow
                label={t("executableLabel")}
                value={subject.executablePath}
                valueTestId="unsandboxed-executable-path"
              />
              <DecisionKeyValueRow
                label={t("versionLabel")}
                value={subject.runtimeVersion ?? t("versionUnknown")}
                valueTestId="unsandboxed-version"
              />
              <DecisionKeyValueRow
                label={t("commandLabel")}
                value={subject.commandLine}
                valueTestId="unsandboxed-command"
              />
            </DecisionKeyValueList>
          </DecisionSurfaceBox>

          <p className="text-xs text-muted-foreground">{t("invalidation")}</p>

          <div className="flex items-start gap-2.5 rounded-lg bg-muted/70 px-3 py-2.5">
            <Checkbox
              id="unsandboxed-acknowledge"
              checked={acknowledged}
              className="mt-0.5"
              onCheckedChange={(value) => setAcknowledgedForKey(value === true ? subjectKey : null)}
            />
            <Label
              htmlFor="unsandboxed-acknowledge"
              className="cursor-pointer text-xs leading-snug font-normal text-foreground"
            >
              {t("acknowledge")}
            </Label>
          </div>
        </DecisionDialogBody>

        <DecisionDialogFooter>
          <Button variant="outline" onClick={() => handleOpenChange(false)}>
            {t("cancel")}
          </Button>
          <Button
            variant="destructive"
            disabled={!acknowledged || submitting}
            onClick={() => {
              void handleConfirm()
            }}
          >
            {t("confirm")}
          </Button>
        </DecisionDialogFooter>
      </DialogContent>
    </Dialog>
  )
}
