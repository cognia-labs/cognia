"use client"

/**
 * The "Team files" group of the Files sidebar (ADR-0262): one place per
 * workspace this person belongs to where team files are on, and under the
 * selected one its Trash. The group never disappears without a word: with no
 * collaboration session it says how to sign in, a failed read offers Retry,
 * and no enabled workspace says so. Access requests, made and waiting, open
 * from here too, whichever workspace they are about.
 */

import { useState } from "react"
import { useRouter } from "next/navigation"
import { useTranslations } from "next-intl"
import { CloudIcon, InboxIcon, LogInIcon, RotateCwIcon, Share2Icon, Trash2Icon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { useTeamWorkspaces } from "@/hooks/team-files/use-team-workspaces"
import { cn } from "@/lib/utils"
import type { TeamFilesPlacesProps } from "@/types/modules/ports/team-files"

import { TeamAccessRequestsDialog } from "./team-access-requests-dialog"

/** Where a person signs in to their organization's account. */
export const TEAM_FILES_SIGN_IN_HREF = "/me/cloud-account"

const rowHeight = (touch: boolean) => (touch ? "h-11" : "h-8")

export function TeamFilesPlaces({ section, select, touch }: TeamFilesPlacesProps) {
  const t = useTranslations("teamFiles")
  const router = useRouter()
  const { view, retry } = useTeamWorkspaces()
  const [requestsOpen, setRequestsOpen] = useState(false)

  return (
    <div className="flex flex-col" data-testid="team-files-places">
      <div className="flex h-7 items-center px-2 pt-3 text-xs font-medium text-muted-foreground">
        {t("places.label")}
      </div>
      {view.status === "loading" ? (
        <Skeleton
          className={cn("mx-2 rounded-md", rowHeight(touch))}
          aria-label={t("places.loading")}
        />
      ) : view.status === "signed-out" ? (
        <div className="flex flex-col gap-1.5 px-2 py-1" data-testid="team-files-places-signed-out">
          <p className="text-xs text-muted-foreground">{t("places.signedOut")}</p>
          <Button
            variant="outline"
            size="sm"
            className={cn("w-fit", touch && "h-11")}
            onClick={() => router.push(TEAM_FILES_SIGN_IN_HREF)}
            data-testid="team-files-places-sign-in"
          >
            <LogInIcon className="size-3.5" aria-hidden />
            {t("places.signIn")}
          </Button>
        </div>
      ) : view.status === "error" ? (
        <div
          className="flex items-center justify-between gap-2 px-2 py-1"
          data-testid="team-files-places-error"
        >
          <p className="text-xs text-muted-foreground">{t("places.failed")}</p>
          <Button
            variant="ghost"
            size="icon"
            className={touch ? "size-10" : "size-6"}
            aria-label={t("places.retry")}
            onClick={retry}
            data-testid="team-files-places-retry"
          >
            <RotateCwIcon className="size-3.5" aria-hidden />
          </Button>
        </div>
      ) : (
        <ul className="flex flex-col" aria-label={t("places.label")}>
          <li>
            <button
              type="button"
              onClick={() =>
                select({ kind: "team", workspaceId: "", path: "", sharedWithMe: true })
              }
              aria-current={
                section.kind === "team" && section.sharedWithMe === true ? "page" : undefined
              }
              className={cn(
                "flex w-full min-w-0 items-center gap-2 rounded-md px-2 text-left text-sm outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring/60",
                rowHeight(touch),
                section.kind === "team" && section.sharedWithMe === true && "bg-accent font-medium"
              )}
              data-testid="team-files-place-shared-with-me"
            >
              <Share2Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
              <span className="truncate">{t("places.sharedWithMe")}</span>
            </button>
          </li>
          {view.workspaces.length > 0 ? (
            <li>
              <button
                type="button"
                onClick={() => setRequestsOpen(true)}
                className={cn(
                  "flex w-full min-w-0 items-center gap-2 rounded-md px-2 text-left text-sm outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring/60",
                  rowHeight(touch)
                )}
                data-testid="team-files-place-requests"
              >
                <InboxIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                <span className="truncate">{t("requests.title")}</span>
              </button>
              <TeamAccessRequestsDialog open={requestsOpen} onOpenChange={setRequestsOpen} />
            </li>
          ) : null}
          {view.workspaces.length === 0 ? (
            <li>
              <p
                className="px-2 py-1 text-xs text-muted-foreground"
                data-testid="team-files-places-empty"
              >
                {t("places.none")}
              </p>
            </li>
          ) : (
            view.workspaces.map((workspace) => {
              const inWorkspace =
                section.kind === "team" &&
                section.sharedWithMe !== true &&
                section.workspaceId === workspace.id
              const atFolder = inWorkspace && section.kind === "team" && section.trash !== true
              const atTrash = inWorkspace && section.kind === "team" && section.trash === true
              return (
                <li key={workspace.id} className="flex flex-col">
                  <button
                    type="button"
                    onClick={() => select({ kind: "team", workspaceId: workspace.id, path: "" })}
                    aria-current={atFolder ? "page" : undefined}
                    className={cn(
                      "flex w-full min-w-0 items-center gap-2 rounded-md px-2 text-left text-sm outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring/60",
                      rowHeight(touch),
                      atFolder && "bg-accent font-medium"
                    )}
                    data-testid={`team-files-place-${workspace.id}`}
                  >
                    <CloudIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                    <span className="truncate">{workspace.name}</span>
                    {workspace.featureState === "read-only" ? (
                      <span className="ml-auto shrink-0 text-xs text-muted-foreground">
                        {t("places.readOnly")}
                      </span>
                    ) : null}
                  </button>
                  {inWorkspace ? (
                    <button
                      type="button"
                      onClick={() =>
                        select({ kind: "team", workspaceId: workspace.id, path: "", trash: true })
                      }
                      aria-current={atTrash ? "page" : undefined}
                      className={cn(
                        "flex w-full min-w-0 items-center gap-2 rounded-md pr-2 pl-8 text-left text-sm outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring/60",
                        rowHeight(touch),
                        atTrash && "bg-accent font-medium"
                      )}
                      data-testid={`team-files-place-trash-${workspace.id}`}
                    >
                      <Trash2Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                      <span className="truncate">{t("places.trash")}</span>
                    </button>
                  ) : null}
                </li>
              )
            })
          )}
        </ul>
      )}
    </div>
  )
}
