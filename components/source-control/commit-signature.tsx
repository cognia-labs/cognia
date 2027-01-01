"use client"

/** Whether a commit is signed, by whom, and what this machine can say about it. */

import { useTranslations } from "next-intl"
import { ShieldAlertIcon, ShieldCheckIcon, ShieldQuestionIcon, ShieldXIcon } from "lucide-react"
import { useGitRead } from "@/hooks/git/use-git-read"
import { useGitCan } from "@/hooks/git/use-git-can"
import { gitCommitSignature } from "@/lib/git/commands"
import { cn } from "@/lib/utils"
import type { GitCommitSignature, GitSignatureState } from "@cognia/plugin-contract/types/git/index"

const STATE: Record<
  Exclude<GitSignatureState, "none">,
  { icon: typeof ShieldCheckIcon; className: string }
> = {
  good: { icon: ShieldCheckIcon, className: "text-success-ink" },
  untrusted: { icon: ShieldAlertIcon, className: "text-warning-ink" },
  expired: { icon: ShieldAlertIcon, className: "text-warning-ink" },
  revoked: { icon: ShieldXIcon, className: "text-destructive" },
  bad: { icon: ShieldXIcon, className: "text-destructive" },
  unverifiable: { icon: ShieldQuestionIcon, className: "text-muted-foreground" },
}

export function SignatureLabel({ signature }: { signature: GitCommitSignature }) {
  const t = useTranslations("sourceControl.signature")
  const { state, signer, key, format } = signature
  if (state === "none") return <span className="text-muted-foreground">{t("none")}</span>
  const { icon: Icon, className } = STATE[state]
  const who = signer ?? key
  const detail = [format ? t(`format.${format}`) : null, key].filter(Boolean).join(" · ")
  return (
    <span
      className={cn("inline-flex min-w-0 items-center gap-1", className)}
      title={detail || undefined}
      data-testid="signature"
      data-state={state}
    >
      <Icon className="size-3 shrink-0" aria-hidden />
      <span className="truncate">{who ? t(`${state}By`, { signer: who }) : t(state)}</span>
    </span>
  )
}

/** Nothing for a commit without one: most have none, and that is no fault. */
export function CommitSignature({ rootDir, sha }: { rootDir: string; sha: string }) {
  const can = useGitCan()
  const { data } = useGitRead(
    `${rootDir}\u0000signature\u0000${sha}`,
    () => gitCommitSignature(rootDir, sha),
    { enabled: can("git_commit_signature") }
  )
  return data && data.state !== "none" ? <SignatureLabel signature={data} /> : null
}
