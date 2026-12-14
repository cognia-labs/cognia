"use client"

/**
 * What a lightweight SSH workspace cannot do, said where the person reaches
 * for it (ADR-0082 D1.2, amended by ADR-0235).
 *
 * The workspace is zero-deployment: it works from this desktop over SSH and
 * SFTP, so whatever needs a process that stays on the machine (a run that
 * continues offline, an OS or container sandbox, a scheduled task, a bot, an
 * external agent CLI) needs a Cognia Host installed there. Each surface that
 * offers one of those draws this in place of the action, naming the
 * capability, and offers the installer for the very host the conversation is
 * bound to (`SshHostInstallEntry`, ADR-0235 P5).
 */

import { useTranslations } from "next-intl"
import { ServerCogIcon } from "lucide-react"

import { SshHostInstallEntry } from "@/components/devices/host-install/host-install-sheet"
import type { HostInstallOnlyCapability } from "@/lib/terminal/lightweight-ssh-workspace"
import type { SessionSshWorkspaceBinding } from "@/lib/terminal/ssh-workspace-binding"
import { cn } from "@/lib/utils"

export interface SshWorkspaceHostGuidanceProps {
  binding: Pick<SessionSshWorkspaceBinding, "profileId" | "remoteRoot">
  capability: HostInstallOnlyCapability
  className?: string
}

export function SshWorkspaceHostGuidance({
  binding,
  capability,
  className,
}: SshWorkspaceHostGuidanceProps) {
  const t = useTranslations("terminal.sshWorkspace.hostOnly")
  return (
    <div
      className={cn(
        "space-y-1.5 rounded-md border border-amber-500/30 bg-amber-500/5 px-2.5 py-2",
        className
      )}
      data-testid="ssh-workspace-host-guidance"
      data-capability={capability}
    >
      <p className="flex items-start gap-1.5 text-xs">
        <ServerCogIcon className="mt-0.5 size-3.5 shrink-0 text-amber-600" aria-hidden />
        <span>
          <span className="font-medium">{t(`capability.${capability}`)}</span>{" "}
          <span className="text-muted-foreground">{t("explain")}</span>
        </span>
      </p>
      <SshHostInstallEntry profileId={binding.profileId} />
    </div>
  )
}
