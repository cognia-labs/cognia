"use client"

/**
 * The backend of the place in view (ADR-0262). Most places are the page's
 * own library, already mounted above; a team files place is the
 * collaboration server's, mounted here by the team files module through its
 * port (`types/modules/ports/team-files.ts`), around the same page body.
 *
 * Until the port has loaded the body waits on a skeleton; with no provider
 * (the module inactive, or a stale `?section=team:…` link) the page goes back
 * to All and says why, instead of drawing a place nothing can fill.
 */

import { useEffect, type ReactNode } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import { Skeleton } from "@/components/ui/skeleton"
import { usePort } from "@/hooks/modules/use-port"
import { useFilesLibraryStore } from "@/stores/files-library"

export function FilesLocation({ children }: { children: ReactNode }) {
  const section = useFilesLibraryStore((s) => s.section)
  const lens = useFilesLibraryStore((s) => s.lens)
  const search = useFilesLibraryStore((s) => s.search)
  const teamSearchScope = useFilesLibraryStore((s) => s.teamSearchScope)
  const selectedKey = useFilesLibraryStore((s) => s.selectedKey)
  const teamFiles = usePort("team-files")

  if (section.kind !== "team") return children
  if (teamFiles === undefined) return <FilesLocationLoading />
  if (teamFiles === null) return <LeaveUnavailableTeamPlace />
  return (
    // One backend per workspace: moving between its folders keeps its state.
    <teamFiles.Location
      key={section.workspaceId}
      section={section}
      lens={lens}
      search={search}
      searchScope={teamSearchScope}
      selectedKey={selectedKey}
    >
      {children}
    </teamFiles.Location>
  )
}

function FilesLocationLoading() {
  const t = useTranslations("files")
  return (
    <div
      className="grid grid-cols-[repeat(auto-fill,minmax(11rem,1fr))] gap-4 p-4"
      aria-busy="true"
      aria-label={t("loading")}
      data-testid="files-location-loading"
    >
      {Array.from({ length: 6 }, (_, index) => (
        <Skeleton key={index} className="aspect-square rounded-xl" />
      ))}
    </div>
  )
}

function LeaveUnavailableTeamPlace() {
  const t = useTranslations("files")
  const setSection = useFilesLibraryStore((s) => s.setSection)
  useEffect(() => {
    toast.info(t("team.unavailable"))
    setSection({ kind: "all" })
  }, [setSection, t])
  return <FilesLocationLoading />
}
