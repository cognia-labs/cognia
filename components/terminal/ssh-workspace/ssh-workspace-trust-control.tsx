"use client"

/**
 * A lightweight SSH workspace's trust, shown where the person works and
 * changeable there (ADR-0082 D1.2): on the conversation's environment chip
 * and above the remote file tree.
 *
 * It says what the state allows, and offers the one change that makes sense
 * from it: trust a restricted folder, or stop trusting a trusted one. A server
 * whose key this desktop has not pinned yet cannot be trusted (there is no
 * key to trust it under) and says how to pin one. The facade enforces the
 * state at every write and command; this control only reads and changes it.
 */

import { useTranslations } from "next-intl"
import { ShieldAlertIcon, ShieldCheckIcon, ShieldQuestionIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import {
  useSshWorkspaceTrust,
  type SshWorkspaceTrustView,
} from "@/hooks/terminal/use-ssh-workspace-trust"
import type { SessionSshWorkspaceBinding } from "@/lib/terminal/ssh-workspace-binding"
import { cn } from "@/lib/utils"

export interface SshWorkspaceTrustControlProps {
  binding: Pick<SessionSshWorkspaceBinding, "profileId" | "remoteRoot">
  className?: string
}

/** What the control draws for a view: one name per state, including the two before an answer. */
export type SshWorkspaceTrustDisplayState =
  "trusted" | "restricted" | "unpinned" | "unavailable" | "checking" | "noProfile"

export function sshWorkspaceTrustDisplayState(
  view: Pick<SshWorkspaceTrustView, "profileProblem" | "trust">
): SshWorkspaceTrustDisplayState {
  if (view.profileProblem) return "noProfile"
  return view.trust === null ? "checking" : view.trust.state
}

/** The control over a binding, reading its trust itself. */
export function SshWorkspaceTrustControl({ binding, className }: SshWorkspaceTrustControlProps) {
  const view = useSshWorkspaceTrust(binding)
  return <SshWorkspaceTrustControlView view={view} className={className} />
}

/**
 * The control over a view a caller already reads, for a surface that also
 * shows the state elsewhere (the environment chip's trigger) and must not ask
 * the Host twice.
 */
export function SshWorkspaceTrustControlView({
  view,
  className,
}: {
  view: SshWorkspaceTrustView
  className?: string
}) {
  const t = useTranslations("terminal.sshWorkspace.trust")
  const state = sshWorkspaceTrustDisplayState(view)

  const icon =
    state === "trusted" ? (
      <ShieldCheckIcon className="size-3.5 shrink-0 text-emerald-600" aria-hidden />
    ) : state === "restricted" ? (
      <ShieldAlertIcon className="size-3.5 shrink-0 text-amber-600" aria-hidden />
    ) : (
      <ShieldQuestionIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
    )

  const description =
    state === "noProfile"
      ? t(view.profileProblem === "remote-scope" ? "remoteScope" : "profileMissing")
      : state === "checking"
        ? t("checking")
        : state === "unavailable"
          ? t("unavailable", { reason: view.trust?.error ?? "" })
          : t(`state.${state}`)

  return (
    <div
      className={cn("space-y-1.5 text-xs", className)}
      data-testid="ssh-workspace-trust"
      data-trust-state={state}
    >
      <div className="flex items-start gap-1.5">
        {icon}
        <div className="min-w-0 flex-1">
          <p className="font-medium">{t(`label.${state}`)}</p>
          <p className="text-muted-foreground">{description}</p>
        </div>
      </div>
      {state === "trusted" ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={view.pending}
          onClick={() => void view.revokeFolder()}
          data-testid="ssh-workspace-revoke"
        >
          {t("revoke")}
        </Button>
      ) : state === "restricted" ? (
        <Button
          type="button"
          size="sm"
          disabled={view.pending}
          onClick={() => void view.trustFolder()}
          data-testid="ssh-workspace-trust-folder"
        >
          {t("trustFolder")}
        </Button>
      ) : null}
      {view.error ? (
        <p className="text-destructive" role="alert" data-testid="ssh-workspace-trust-error">
          {t("changeFailed", { reason: view.error })}
        </p>
      ) : null}
    </div>
  )
}
