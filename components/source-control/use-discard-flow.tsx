"use client"

/**
 * The one way a person discards changes: list what would go, let them confirm
 * that list, then discard exactly it.
 *
 * Every surface that offers a discard (a row, a group, a hunk, the toolbar, the
 * workbench) goes through here, so the confirmation preference and what a
 * confirmation covers cannot differ between them. With confirmation turned off
 * the list is still read first and still bounds what goes.
 */

import { useCallback, useRef, useState, type ReactNode } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import type { UseGitActionsResult } from "@/hooks/git/use-git-actions"
import { useSourceControlPrefs } from "@/hooks/git/use-source-control-prefs"
import { repoLabel } from "@/lib/git/repo-label"
import type { GitDiscardPreview } from "@cognia/plugin-contract/types/git/index"
import { DiscardConfirmDialog } from "./discard-confirm-dialog"

export interface DiscardRequest {
  /** The file it is about, when it is about one. */
  fileName?: string
  /** What to discard. Left out, it is every change in the repository. */
  paths?: string[]
  /** One hunk of `fileName` instead of whole files. */
  hunkPatch?: string
  /** Runs once it is discarded. */
  onDiscarded?: () => void
}

interface PendingDiscard extends DiscardRequest {
  rootDir: string
  branch: string | null
  preview: GitDiscardPreview | null
  changed: boolean
  busy: boolean
}

export type DiscardActions = Pick<UseGitActionsResult, "discard" | "previewDiscard">

/** A path that is neither tracked nor on disk has nothing left to lose. */
function stillThere(preview: GitDiscardPreview): GitDiscardPreview {
  return {
    ...preview,
    targets: preview.targets.filter((target) => target.tracked || target.stamp !== null),
  }
}

export function useDiscardFlow({
  rootDir,
  branch,
  actions,
}: {
  rootDir: string | null
  branch: string | null
  actions: DiscardActions
}): { requestDiscard: (request: DiscardRequest) => void; discardDialog: ReactNode } {
  const t = useTranslations("sourceControl")
  const { prefs } = useSourceControlPrefs()
  const confirmFirst = prefs.confirmDiscard
  const [pending, setPending] = useState<PendingDiscard | null>(null)
  const [boundRoot, setBoundRoot] = useState(rootDir)
  if (boundRoot !== rootDir) {
    setBoundRoot(rootDir)
    setPending(null)
  }
  // Answers that arrive after the dialog was closed or asked again are dropped.
  const turn = useRef(0)

  const preview = useCallback(
    async (request: DiscardRequest): Promise<GitDiscardPreview | null> => {
      const { value } = await actions.previewDiscard(request.paths)
      if (!value) return null
      const shown = stillThere(value)
      if (shown.targets.length > 0) return shown
      toast.info(t("discard.nothing"))
      return null
    },
    [actions, t]
  )

  const discard = useCallback(
    (request: DiscardRequest, shown: GitDiscardPreview | null, root: string) =>
      request.hunkPatch !== undefined
        ? actions.discard([], { hunkPatch: request.hunkPatch, expectedRootDir: root })
        : actions.discard(shown?.targets.map((target) => target.path) ?? [], {
            confirmed: shown ?? undefined,
            expectedRootDir: root,
          }),
    [actions]
  )

  const requestDiscard = useCallback(
    (request: DiscardRequest) => {
      if (!rootDir) return
      const mine = ++turn.current
      const isHunk = request.hunkPatch !== undefined
      const start = async () => {
        if (!confirmFirst) {
          const shown = isHunk ? null : await preview(request)
          if (!isHunk && !shown) return
          const failure = await discard(request, shown, rootDir)
          if (!failure) request.onDiscarded?.()
          else if (shown && failure.kind === "targetChanged") toast.error(t("errors.targetChanged"))
          return
        }
        setPending({
          ...request,
          rootDir,
          branch,
          preview: null,
          changed: false,
          busy: false,
        })
        if (isHunk) return
        const shown = await preview(request)
        if (turn.current !== mine) return
        setPending((current) => (current && shown ? { ...current, preview: shown } : null))
      }
      void start()
    },
    [branch, confirmFirst, discard, preview, rootDir, t]
  )

  const close = useCallback(() => {
    turn.current += 1
    setPending(null)
  }, [])

  const confirm = useCallback(async () => {
    if (!pending || pending.busy) return
    const mine = ++turn.current
    setPending({ ...pending, busy: true })
    const failure = await discard(pending, pending.preview, pending.rootDir)
    if (!failure) pending.onDiscarded?.()
    if (turn.current !== mine) return
    if (failure?.kind !== "targetChanged" || pending.hunkPatch !== undefined) {
      setPending(null)
      return
    }
    const shown = await preview(pending)
    if (turn.current !== mine) return
    setPending(shown ? { ...pending, preview: shown, changed: true, busy: false } : null)
  }, [discard, pending, preview])

  const discardDialog = (
    <DiscardConfirmDialog
      open={pending !== null}
      onOpenChange={(open) => {
        if (!open && !pending?.busy) close()
      }}
      onConfirm={() => void confirm()}
      targets={pending?.preview?.targets ?? null}
      fileName={pending?.fileName}
      hunkPatch={pending?.hunkPatch}
      everything={pending !== null && !pending.paths && pending.hunkPatch === undefined}
      changed={pending?.changed}
      busy={pending?.busy}
      targetSummary={pending ? repoLabel(pending.rootDir, pending.branch) : null}
    />
  )

  return { requestDiscard, discardDialog }
}
