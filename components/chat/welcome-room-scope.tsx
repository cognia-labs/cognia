"use client"

/**
 * The group chat a welcome starts in (ADR-0270 §5).
 *
 * A group chat's "+" opens the same welcome as New conversation, so the
 * welcome has to say where its first message lands: "Start in the Frontend Review
 * group chat". The conversation is created on send, in that group chat. The
 * line names a group chat that still exists; while the row loads, or once the
 * group chat is gone, it says nothing rather than a bare id.
 */

import { useTranslations } from "next-intl"
import { UsersIcon } from "lucide-react"
import type { Team } from "@cognia/agent-config-types"

import { useClientLiveQuery } from "@/hooks/data"
import { getTeam } from "@/lib/db/teams"

export function WelcomeRoomScope({ teamId }: { teamId: string }) {
  const t = useTranslations("chat.empty.roomScope")
  const team = useClientLiveQuery<Team | undefined>(() => getTeam(teamId), [teamId], undefined)
  if (!team) return null
  return (
    <div className="mx-auto flex w-full max-w-[52rem] px-3 pb-1.5 sm:px-5">
      <p
        className="inline-flex min-w-0 items-center gap-1.5 rounded-full border border-border/70 bg-muted/40 px-2.5 py-0.5 text-xs text-muted-foreground"
        data-testid="welcome-room-scope"
      >
        <UsersIcon className="size-3.5 shrink-0" aria-hidden />
        <span className="truncate">{t("label", { name: team.name })}</span>
      </p>
    </div>
  )
}
