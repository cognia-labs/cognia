"use client"

/**
 * `/issues` — the total issue board.
 *
 * Deep links use `?id=` read through `useSearchParams()` inside `<Suspense>`,
 * not a dynamic `[id]` route: this app is a Next.js static export consumed by
 * Tauri and Capacitor, so `[id]` segments do not exist at runtime. Same idiom
 * as `app/memory/page.tsx` and `app/goals/page.tsx`.
 *
 * What a link names is looked up here (`useTrackerLink`), for the desktop
 * console and the phone body alike: `?identifier=MERC-12` is what text links
 * to, and any link may name a row of another workspace, which is then opened.
 */

import RouteBody from "./route-body"
import { Suspense, useState } from "react"
import { useSearchParams } from "next/navigation"

import { useTrackerLink } from "@/hooks/issues/use-tracker-link"
import {
  ISSUE_ASSIGNEE_PARAM,
  ISSUE_IDENTIFIER_PARAM,
  ISSUE_SOURCE_PARAM,
} from "@/lib/issues/hrefs"
import type { TrackerLink } from "@/lib/issues/link-target"
import { ISSUE_SOURCE_KINDS, type IssueSourceKind } from "@/types/issues/unified"

/** The `?source=` of a deep link, when it names a source this build knows. */
function readSelectedSource(value: string | null): IssueSourceKind | undefined {
  return ISSUE_SOURCE_KINDS.find((kind) => kind === value)
}

/** What the address names. An issue wins over the container or cycle around it. */
function readLink(params: { get(name: string): string | null }): TrackerLink | undefined {
  const id = params.get("id")
  if (id) return { kind: "issue", id, source: readSelectedSource(params.get(ISSUE_SOURCE_PARAM)) }
  const identifier = params.get(ISSUE_IDENTIFIER_PARAM)
  if (identifier) return { kind: "identifier", identifier }
  const project = params.get("project")
  if (project) return { kind: "project", id: project }
  const cycle = params.get("cycle")
  return cycle ? { kind: "cycle", id: cycle } : undefined
}

function IssuesPageInner() {
  const params = useSearchParams()
  const link = readLink(params)
  const target = useTrackerLink(link)

  // Opening on an identifier waits for its lookup rather than show the board
  // unselected and jump. A board already open stays, whatever link comes next.
  const waiting = link?.kind === "identifier" && target.status === "loading"
  const [opened, setOpened] = useState(!waiting)
  if (!opened && !waiting) setOpened(true)
  if (!opened && waiting) return null

  const initialSelectedId =
    link?.kind === "issue"
      ? link.id
      : link?.kind === "identifier" && target.status === "found"
        ? target.id
        : undefined
  const initialSelectedSource =
    link?.kind === "issue" ? link.source : initialSelectedId ? ("local" as const) : undefined

  return (
    <RouteBody
      initialSelectedId={initialSelectedId}
      initialSelectedSource={initialSelectedSource}
      initialProjectId={params.get("project") ?? undefined}
      initialCycleId={params.get("cycle") ?? undefined}
      initialAssignee={params.get(ISSUE_ASSIGNEE_PARAM) ?? undefined}
    />
  )
}

export default function IssuesPage() {
  return (
    <Suspense fallback={null}>
      <IssuesPageInner />
    </Suspense>
  )
}
