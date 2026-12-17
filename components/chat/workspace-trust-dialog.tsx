"use client"

import { useState } from "react"
import { useTranslations } from "next-intl"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { ShieldAlertIcon } from "lucide-react"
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
import { cn } from "@/lib/utils"
import { trustWorkspaceRoot } from "@/lib/workspace/trust-actions"
import { loggers } from "@cognia/logging"

interface Props {
  /**
   * Absolute path to the workspace whose `.claude/settings.json` carries
   * hooks (or other side-effecting config). When `null`, the dialog stays
   * closed.
   */
  workspacePath: string | null
  /**
   * What's about to run if the user trusts. Free-form list shown in the body
   * — e.g. `["UserPromptSubmit hook (command)", "PreToolUse hook on Bash"]`.
   * Lets the user see what's at stake before clicking Trust.
   */
  pendingActions: string[]
  /**
   * Called after the user picks a decision. The handler decides what happens
   * next (re-run the gated action on `trusted=true`; surface a toast or just
   * cancel on `false`). Caller is responsible for closing the dialog by
   * setting `workspacePath` back to `null`.
   */
  onResolved: (trusted: boolean) => void
}

/**
 * First-time-trust prompt for projects that ship hooks or auto-running
 * skills via `.claude/settings.json` or `.claude/commands/`. Mirrors the
 * VS Code workspace-trust pattern: persisted per absolute path; revocable.
 */
export function WorkspaceTrustDialog({ workspacePath, pendingActions, onResolved }: Props) {
  const t = useTranslations("chat.workspaceTrust")
  const [busy, setBusy] = useState(false)
  const [errorState, setErrorState] = useState<{ path: string; message: string } | null>(null)
  const open = !!workspacePath
  const errorMessage =
    workspacePath && errorState?.path === workspacePath ? errorState.message : null

  async function handleTrust() {
    if (!workspacePath) return
    setBusy(true)
    setErrorState(null)
    try {
      await trustWorkspaceRoot(workspacePath)
      onResolved(true)
    } catch (err) {
      loggers.chat.error("trustWorkspaceRoot failed", err, { workspacePath })
      setErrorState({
        path: workspacePath,
        message: err instanceof Error && err.message ? err.message : t("saveFailed"),
      })
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open={open}>
      <DialogContent
        showCloseButton={false}
        className={cn(DECISION_DIALOG_CONTENT_CLASS, "sm:max-w-xl")}
      >
        <DecisionDialogHeader tone="warning" icon={<ShieldAlertIcon />}>
          <DialogTitle className="text-[15px] leading-snug font-semibold">{t("title")}</DialogTitle>
          <DialogDescription className="text-[12.5px] leading-relaxed">
            {t("description")}
          </DialogDescription>
        </DecisionDialogHeader>

        {workspacePath && (
          <DecisionDialogBody>
            <DecisionSurfaceBox>
              <DecisionKeyValueList>
                <DecisionKeyValueRow label={t("workspaceLabel")} value={workspacePath} />
                {pendingActions.length > 0 && (
                  <DecisionKeyValueRow
                    label={t("aboutToRunLabel")}
                    mono={false}
                    value={
                      <ul className="list-disc space-y-0.5 pl-4">
                        {pendingActions.map((a, i) => (
                          <li key={i}>{a}</li>
                        ))}
                      </ul>
                    }
                  />
                )}
              </DecisionKeyValueList>
            </DecisionSurfaceBox>
            <p className="text-xs text-muted-foreground">{t("revokeHint")}</p>
            {errorMessage ? (
              <DecisionCallout tone="danger" role="alert" data-testid="workspace-trust-error">
                {errorMessage}
              </DecisionCallout>
            ) : null}
          </DecisionDialogBody>
        )}

        <DecisionDialogFooter>
          <Button variant="outline" disabled={busy} onClick={() => onResolved(false)}>
            {t("dontRun")}
          </Button>
          <Button disabled={busy} onClick={handleTrust}>
            {busy ? t("saving") : t("trust")}
          </Button>
        </DecisionDialogFooter>
      </DialogContent>
    </Dialog>
  )
}
