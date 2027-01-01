"use client"

/**
 * What a person may still do with a file or folder after one grant was taken
 * away, and what gives it to them. Access adds up from their role, from grants
 * on folders above and from direct ones, so ending one rule is not the same as
 * ending access; when the server cannot say what is left, this says that.
 */

import { useFormatter, useTranslations } from "next-intl"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import type { ServerRead } from "@/hooks/team-files/use-server-read"
import type { TeamFileAccess, TeamFileAccessSource, TeamFilePersonAccess } from "@/types/team-files"

const STILL: Record<Exclude<TeamFileAccess, "none">, string> = {
  read: "access.remaining.read",
  write: "access.remaining.write",
  manage: "access.remaining.manage",
}

export interface RemainingAccessProps {
  /** Who the grant was taken from, as the dialog names them. */
  person: string
  read: ServerRead<TeamFilePersonAccess>
  /** The file or folder the grant was on. */
  resourceId: string
}

export function RemainingAccess({ person, read, resourceId }: RemainingAccessProps) {
  const t = useTranslations("teamFiles")
  const format = useFormatter()

  const reason = (source: TeamFileAccessSource) =>
    source.via === "workspace"
      ? t("access.remaining.viaRole", { role: t(`access.remaining.roles.${source.role}`) })
      : source.resourceId === resourceId
        ? t("access.remaining.viaDirect")
        : t("access.remaining.viaFolder", { path: source.path })

  const access = read.value?.access
  return (
    <div
      role="status"
      aria-busy={read.pending}
      className="flex flex-col gap-2 rounded-lg border p-3 text-sm"
      data-testid="team-access-remaining"
    >
      {read.pending ? (
        <p className="text-muted-foreground">{t("access.remaining.checking", { person })}</p>
      ) : read.error ? (
        <div className="flex items-center justify-between gap-2">
          <p>{t("access.remaining.unknown", { person })}</p>
          <Button
            size="sm"
            variant="outline"
            onClick={read.reload}
            data-testid="team-access-remaining-retry"
          >
            {t("access.listRetry")}
          </Button>
        </div>
      ) : access === undefined || access === "none" ? (
        <p>{t("access.remaining.none", { person })}</p>
      ) : (
        <>
          <p className="font-medium">{t(STILL[access], { person })}</p>
          <ul className="flex flex-col gap-1">
            {read.value!.sources.map((source) => (
              <li
                key={source.via === "grant" ? source.grantId : "workspace"}
                className="flex flex-wrap items-center gap-2 text-muted-foreground"
              >
                <span className="[overflow-wrap:anywhere]">{reason(source)}</span>
                <Badge variant="outline">{t(`access.permissions.${source.access}`)}</Badge>
                {source.via === "grant" && source.expiresAt !== undefined ? (
                  <span className="text-xs">
                    {t("access.remaining.until", {
                      date: format.dateTime(source.expiresAt, { dateStyle: "medium" }),
                    })}
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  )
}
