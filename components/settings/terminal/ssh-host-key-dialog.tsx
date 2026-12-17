"use client"

/**
 * Warning shown when a saved SSH host presents a different key than the one
 * that was trusted on first connect.
 *
 * Deliberately an `AlertDialog` rather than a toast: the connection has already
 * been refused, and the only way forward is a decision the user has to make
 * with both fingerprints in front of them. Re-trusting is the destructive
 * action, so it is the non-default button and never the one focus lands on.
 */

import { useState } from "react"
import { useTranslations } from "next-intl"
import { ShieldAlertIcon, ShieldQuestionIcon } from "lucide-react"

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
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
import type { SshHostKeyChange, SshHostKeyUnknown } from "@/lib/terminal/ssh-host-key"

export interface SshHostKeyDialogProps {
  /** The mismatch to explain. `null` keeps the changed-key dialog closed. */
  change: SshHostKeyChange | null
  /** An unverified first-connection key waiting for pre-auth confirmation. */
  unknown?: SshHostKeyUnknown | null
  /** Dismiss without changing what is trusted. */
  onDismiss: () => void
  /** Forget the stored key so the next connection re-learns this one. */
  onTrust: (change: SshHostKeyChange) => Promise<void> | void
  /** Explicitly trust the first-connection fingerprint and proceed with auth. */
  onAcceptUnknown?: (unknown: SshHostKeyUnknown) => Promise<void> | void
  /**
   * Whether re-trusting can happen from this shell.
   *
   * `ssh_forget_host_key` is a desktop-only command, but the mismatch itself is
   * worth showing wherever a connection was attempted: both fingerprints are
   * exactly what the user needs in order to go and verify one out of band.
   * Defaults to `true` so the Settings editor, which only ever runs on the
   * desktop, is unchanged.
   */
  canTrust?: boolean
  /** Shown in place of the re-trust button when {@link canTrust} is false. */
  unavailableReason?: string
}

export function SshHostKeyDialog({
  change,
  unknown = null,
  onDismiss,
  onTrust,
  onAcceptUnknown,
  canTrust = true,
  unavailableReason,
}: SshHostKeyDialogProps) {
  const t = useTranslations("settings.terminal.ssh.hostKeyChanged")
  const tUnknown = useTranslations("settings.terminal.ssh.hostKeyUnknown")
  const [busy, setBusy] = useState(false)

  async function trust(): Promise<void> {
    if (!change) return
    setBusy(true)
    try {
      await onTrust(change)
    } catch {
      // Reporting is the caller's job — it knows whether a failed re-trust is
      // a toast, a log, or a retry. Swallowing here only keeps a rejection
      // from escaping as an unhandled promise; the `finally` still re-enables
      // the buttons so the user can retry or back out.
    } finally {
      setBusy(false)
    }
  }

  async function acceptUnknown(): Promise<void> {
    if (!unknown || !onAcceptUnknown) return
    setBusy(true)
    try {
      await onAcceptUnknown(unknown)
    } catch {
      // Caller reports errors; keep buttons responsive.
    } finally {
      setBusy(false)
    }
  }

  if (change === null && unknown !== null) {
    return (
      <AlertDialog
        open
        onOpenChange={(open) => {
          if (!open && !busy) onDismiss()
        }}
      >
        <AlertDialogContent
          className={DECISION_DIALOG_CONTENT_CLASS}
          data-testid="ssh-host-key-unknown-dialog"
        >
          <DecisionDialogHeader tone="warning" icon={<ShieldQuestionIcon />}>
            <AlertDialogTitle className="text-[15px] leading-snug font-semibold">
              {tUnknown("title")}
            </AlertDialogTitle>
            <AlertDialogDescription className="text-[12.5px] leading-relaxed">
              {tUnknown("body", { host: unknown.host, port: unknown.port })}
            </AlertDialogDescription>
          </DecisionDialogHeader>

          <DecisionDialogBody>
            <DecisionSurfaceBox>
              <DecisionKeyValueList>
                <DecisionKeyValueRow
                  label={tUnknown("keyType")}
                  value={unknown.keyType}
                  valueTestId="ssh-host-key-unknown-type"
                />
                <DecisionKeyValueRow
                  label={tUnknown("fingerprint")}
                  value={unknown.presentedFingerprint}
                  valueTestId="ssh-host-key-unknown-fingerprint"
                />
              </DecisionKeyValueList>
            </DecisionSurfaceBox>

            <p className="text-xs text-muted-foreground">{tUnknown("guidance")}</p>

            {!canTrust && unavailableReason ? (
              <p className="text-xs text-muted-foreground" data-testid="ssh-host-key-desktop-only">
                {unavailableReason}
              </p>
            ) : null}
          </DecisionDialogBody>

          <DecisionDialogFooter>
            <AlertDialogCancel disabled={busy} data-testid="ssh-host-key-cancel">
              {tUnknown("cancel")}
            </AlertDialogCancel>
            {canTrust && onAcceptUnknown ? (
              <AlertDialogAction
                disabled={busy}
                onClick={(event) => {
                  event.preventDefault()
                  void acceptUnknown()
                }}
                data-testid="ssh-host-key-accept-unknown"
              >
                {busy ? tUnknown("trusting") : tUnknown("trust")}
              </AlertDialogAction>
            ) : null}
          </DecisionDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    )
  }

  return (
    <AlertDialog
      open={change !== null}
      onOpenChange={(open) => {
        if (!open && !busy) onDismiss()
      }}
    >
      <AlertDialogContent
        className={DECISION_DIALOG_CONTENT_CLASS}
        data-testid="ssh-host-key-dialog"
      >
        <DecisionDialogHeader tone="danger" icon={<ShieldAlertIcon />}>
          <AlertDialogTitle className="text-[15px] leading-snug font-semibold">
            {t("title")}
          </AlertDialogTitle>
          <AlertDialogDescription className="text-[12.5px] leading-relaxed">
            {change ? t("body", { host: change.host, port: change.port }) : null}
          </AlertDialogDescription>
        </DecisionDialogHeader>

        <DecisionDialogBody>
          <DecisionSurfaceBox>
            <DecisionKeyValueList>
              <DecisionKeyValueRow
                label={t("expected")}
                value={change?.knownFingerprint ?? t("unknownFingerprint")}
                valueTestId="ssh-host-key-expected"
              />
              <DecisionKeyValueRow
                label={t("presented")}
                value={change?.presentedFingerprint}
                tone="danger"
                valueTestId="ssh-host-key-presented"
              />
            </DecisionKeyValueList>
          </DecisionSurfaceBox>

          <DecisionCallout tone="danger">{t("guidance")}</DecisionCallout>

          {/*
            Said in place of the button rather than instead of the dialog. A
            companion that hides the whole warning leaves the user with a bare
            connection failure and no fingerprints, which is strictly less than
            it can give them.
          */}
          {!canTrust && unavailableReason ? (
            <p className="text-xs text-muted-foreground" data-testid="ssh-host-key-desktop-only">
              {unavailableReason}
            </p>
          ) : null}
        </DecisionDialogBody>

        <DecisionDialogFooter>
          <AlertDialogCancel disabled={busy} data-testid="ssh-host-key-cancel">
            {t("cancel")}
          </AlertDialogCancel>
          {canTrust ? (
            <AlertDialogAction
              variant="destructive"
              disabled={busy}
              onClick={(event) => {
                // Keep the dialog mounted through the await so the button can
                // stay disabled; the caller closes it once the key is forgotten.
                event.preventDefault()
                void trust()
              }}
              data-testid="ssh-host-key-trust"
            >
              {busy ? t("trusting") : t("trust")}
            </AlertDialogAction>
          ) : null}
        </DecisionDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

export default SshHostKeyDialog
