"use client"

/**
 * The Files page's URL (ADR-0223): `?section=` carries the place, `?tab=` the
 * lens and `?item=` the previewed item (what ⌘K links to). ADR-0200's `?tab=`
 * values still resolve and are rewritten.
 *
 * The URL is applied to the view, and the URL then follows the place and lens
 * the person picks. Writes read the store directly, so the first pass never
 * overwrites a deep link with the defaults it is about to replace.
 *
 * A link to a team file (ADR-0262) names it by id, and its folder only as
 * it was when the link was made: the file is looked up, and the page follows it
 * to where it is now, or says what became of it.
 */

import { useEffect, useRef } from "react"
import { useRouter, useSearchParams } from "next/navigation"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import {
  DEFAULT_FILES_LENS,
  filesLocationHref,
  parseFilesLocation,
  sameFilesSection,
} from "@/lib/files-library/deep-link"
import { FilesBackendError } from "@/lib/files-library/ops"
import { parseTeamEntryKey, teamParentPath } from "@/lib/files-library/team-section"
import { loadPort } from "@/lib/modules/ports"
import { useFilesLibraryStore } from "@/stores/files-library"
import type { FilesTeamSection } from "@/types/files-library/places"
import type { TeamFilesItem } from "@/types/modules/ports/team-files-queries"

export function useFilesDeepLink(): void {
  const t = useTranslations("files")
  const router = useRouter()
  const params = useSearchParams()
  const section = useFilesLibraryStore((s) => s.section)
  const lens = useFilesLibraryStore((s) => s.lens)
  const query = params?.toString() ?? ""

  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  useEffect(() => {
    /** Go to where the team file behind `item` is now. */
    const follow = async (item: string, workspaceId: string, entryId: string) => {
      const store = useFilesLibraryStore.getState
      // Once the person has gone elsewhere the link has nothing more to say.
      const current = () => mounted.current && store().selectedKey === item
      let file: TeamFilesItem | null
      try {
        const queries = await loadPort("team-files-queries")
        if (!queries) return
        file = await queries.get({ workspaceId, kind: "entry", id: entryId })
      } catch (error) {
        if (!current()) return
        const key = `errors.${error instanceof FilesBackendError ? error.code : "unknown"}`
        toast.error(t("team.linkFailed", { reason: t(t.has(key) ? key : "errors.unknown") }))
        return
      }
      if (!current()) return
      if (file && file.trashedAt === undefined) {
        const place: FilesTeamSection = {
          kind: "team",
          workspaceId,
          path: teamParentPath(file.path),
        }
        if (sameFilesSection(place, store().section)) return
        store().setSection(place)
        store().select(item)
        return
      }
      store().select(null)
      if (!file) {
        toast.error(t("team.linkGone"))
        return
      }
      toast.info(t("team.linkTrashed", { name: file.name }), {
        action: {
          label: t("team.openTrash"),
          onClick: () => store().setSection({ kind: "team", workspaceId, path: "", trash: true }),
        },
      })
    }

    const { location, legacy } = parseFilesLocation(new URLSearchParams(query))
    const store = useFilesLibraryStore.getState()
    const teamFile =
      location.section?.kind === "team" && location.section.trash !== true && location.item
        ? parseTeamEntryKey(location.item)
        : null
    if (location.section && !sameFilesSection(location.section, store.section)) {
      store.setSection(location.section)
    }
    if (location.lens && location.lens !== store.lens) store.setLens(location.lens)
    if (location.item) store.select(location.item)
    if (teamFile) {
      // The file is to be seen in its folder, not through an earlier view.
      store.setSearch("")
      store.setLens(location.lens ?? DEFAULT_FILES_LENS)
      void follow(location.item!, teamFile.workspaceId, teamFile.entryId)
    }
    if (legacy) router.replace(filesLocationHref(location))
    // `t` only words a toast: another locale does not follow the link again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, router])

  useEffect(() => {
    const store = useFilesLibraryStore.getState()
    const { location } = parseFilesLocation(new URLSearchParams(query))
    const urlSection = location.section ?? { kind: "all" as const }
    const urlLens = location.lens ?? "suggested"
    if (sameFilesSection(urlSection, store.section) && urlLens === store.lens) return
    router.replace(filesLocationHref({ section: store.section, lens: store.lens }))
    // `query` is read, not watched: only a change the person made writes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [section, lens, router])
}
