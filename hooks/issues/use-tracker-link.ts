"use client"

/**
 * Follow a tracker deep link: find what it names, open the workspace that holds
 * it, and say so when it cannot be opened.
 *
 * Each link is followed once. Afterwards the open workspace is the person's
 * again: switching away with the link still in the address does not pull them
 * back.
 */

import { useEffect, useMemo, useState } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import { resolveTrackerLink, type TrackerLink } from "@/lib/issues/link-target"
import { useProjectStore } from "@/stores/project/project-store"

export type TrackerLinkState =
  | { status: "none" }
  | { status: "loading" }
  | { status: "found"; id: string }
  | { status: "missing" | "no-access" }

const NONE: TrackerLinkState = { status: "none" }
const LOADING: TrackerLinkState = { status: "loading" }

export function useTrackerLink(link: TrackerLink | undefined): TrackerLinkState {
  const t = useTranslations("issues.link")
  // Before the workspaces are read there is no telling which one can be opened.
  const loaded = useProjectStore((s) => s.loaded)
  // The caller builds the link while rendering, so it is a new object each time.
  const key = link ? JSON.stringify(link) : undefined
  const [result, setResult] = useState<{ key: string; state: TrackerLinkState }>()
  const settled = result && result.key === key ? result.state : undefined

  useEffect(() => {
    if (!key || !loaded || settled) return
    let live = true
    const named = JSON.parse(key) as TrackerLink
    void resolveTrackerLink(named)
      .catch(() => ({ status: "missing" as const }))
      .then((target) => {
        if (!live) return
        if (target.status !== "found") {
          toast.error(t(target.status === "missing" ? `missing.${named.kind}` : "noAccess"))
          setResult({ key, state: { status: target.status } })
          return
        }
        const { workspaceId } = target
        const store = useProjectStore.getState()
        if (workspaceId && workspaceId !== store.activeProjectId) {
          const workspace = store.projects.find((candidate) => candidate.id === workspaceId)
          // A shared workspace opens without a folder here; a local one must exist.
          if (workspace || target.shared) store.setActiveProject(workspaceId)
          if (useProjectStore.getState().activeProjectId !== workspaceId) {
            toast.error(t("noAccess"))
            setResult({ key, state: { status: "no-access" } })
            return
          }
          toast.message(workspace ? t("switched", { name: workspace.name }) : t("switchedShared"))
        }
        setResult({ key, state: { status: "found", id: target.id } })
      })
    return () => {
      live = false
    }
  }, [key, loaded, settled, t])

  return useMemo(() => (key ? (settled ?? LOADING) : NONE), [key, settled])
}
