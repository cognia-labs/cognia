"use client"

/**
 * Merge-conflict resolver for one file. Three ways to get there:
 *
 *  - one side for the whole file, which checks out that stage;
 *  - spot by spot ({@link ConflictBlocksView}), where everything only one side
 *    changed is already merged;
 *  - by hand, in the merged text, with markers where nothing was decided.
 *
 * What was picked or typed is a draft of this conflict, not of this path: when
 * the same file conflicts again with other content it is never applied to it,
 * and hand-written text stays available to copy. The Host checks the same.
 */

import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react"
import dynamic from "next/dynamic"
import type { editor as MonacoEditor } from "monaco-editor"
import { useTheme } from "next-themes"
import { useTranslations } from "next-intl"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { Textarea } from "@/components/ui/textarea"
import { useCopy } from "@/hooks/ui/use-copy"
import { guardDiffEditorModelDisposal } from "@/lib/canvas/monaco-diff-disposal"
import {
  COGNIA_ACTIVE_THEME_ID,
  syncCogniaActiveTheme,
} from "@/lib/canvas/themes/cognia-active-theme"
import { resolveActiveThemeColors } from "@/lib/themes"
import { useSettingsStore } from "@/stores"
import {
  conflictBlocks,
  conflictId,
  hasOpenMarkers,
  markedText,
  mergeBlocks,
  mergedText,
  type ConflictChoice,
} from "@/lib/git/conflict-merge"
import { languageFromPath } from "@/lib/git/language-map"
import { cn } from "@/lib/utils"
import type { GitActionResult } from "@/hooks/git/use-git-actions"
import { diffEditKey, useGitStore, type ConflictDraft } from "@/stores/git/git-store"
import type {
  ConflictSide,
  GitConflict,
  GitConflictStages,
} from "@cognia/plugin-contract/types/git/index"
import { ConflictBlocksView } from "./conflict-blocks-view"

const MonacoDiff = dynamic(
  () => import("@/lib/canvas/monaco-loader").then((m) => m.loadMonacoDiffEditor()),
  {
    ssr: false,
    loading: () => <Spinner className="m-4 size-4" />,
  }
)

export interface ConflictResolution {
  mergedContent?: string
  side?: ConflictSide
  /** The conflict that was on screen; another one at this path is refused. */
  expectedStages?: GitConflictStages
}

interface ConflictResolverProps {
  rootDir: string
  conflict: GitConflict
  onResolve?: (resolution: ConflictResolution) => Promise<GitActionResult>
  /**
   * `touch` for the phone's drawer: the path gets its own line, the three
   * accept buttons share the row at a 44px tap height, and the diff renders
   * inline, since two columns of code do not fit in 375px.
   */
  density?: "compact" | "touch"
}

export function ConflictResolver({
  rootDir,
  conflict,
  onResolve,
  density = "compact",
}: ConflictResolverProps) {
  const touch = density === "touch"
  const t = useTranslations("sourceControl")
  const { resolvedTheme } = useTheme()
  const containerRef = useRef<HTMLDivElement | null>(null)
  const editorRef = useRef<MonacoEditor.IStandaloneDiffEditor | null>(null)
  const monacoRef = useRef<typeof import("monaco-editor") | null>(null)

  const appearanceColorTheme = useSettingsStore((s) => s.colorTheme)
  const appearanceActiveCustomThemeId = useSettingsStore((s) => s.activeCustomThemeId)
  const appearanceCustomThemes = useSettingsStore((s) => s.customThemes)

  const isBinary = Boolean(
    conflict.isBinary || conflict.oursState === "binary" || conflict.theirsState === "binary"
  )
  const oursAbsent = conflict.oursState === "absent"
  const theirsAbsent = conflict.theirsState === "absent"
  const isModifyDelete = oursAbsent || theirsAbsent
  const canMergeText = !isBinary && !isModifyDelete

  const id = conflictId(conflict)
  const draftKey = diffEditKey(rootDir, conflict.path)
  const stored = useGitStore((state) => state.conflictDrafts[draftKey])
  const setConflictDraft = useGitStore((state) => state.setConflictDraft)
  const draft: ConflictDraft =
    stored?.conflict === id
      ? stored
      : { conflict: id, choices: {}, text: null, earlier: stored?.text ?? stored?.earlier ?? null }
  const updateDraft = (patch: Partial<ConflictDraft>) =>
    setConflictDraft(draftKey, { ...draft, ...patch })
  const { copied, copy } = useCopy({ scope: "conflict-resolver" })

  const merge = useMemo(
    () => (canMergeText ? mergeBlocks(conflict) : null),
    [canMergeText, conflict]
  )
  const spots = useMemo(() => (merge ? conflictBlocks(merge) : []), [merge])
  const open = spots.filter((_, index) => !draft.choices[index]).length
  const [comparing, setComparing] = useState(false)
  const view: "spots" | "compare" | "text" =
    draft.text !== null ? "text" : merge && !comparing ? "spots" : "compare"
  const unfinished = draft.text !== null ? hasOpenMarkers(draft.text) : open > 0

  const [resolving, setResolving] = useState(false)
  const resolve = async (resolution: Omit<ConflictResolution, "expectedStages">) => {
    if (!onResolve || resolving) return
    setResolving(true)
    try {
      const failure = await onResolve({
        ...resolution,
        ...(conflict.stages ? { expectedStages: conflict.stages } : {}),
      })
      if (!failure) setConflictDraft(draftKey, null)
    } finally {
      setResolving(false)
    }
  }
  const disabled = !onResolve || resolving

  /** Write by hand from here, keeping what was picked so far. */
  const editText = () =>
    updateDraft({ text: merge ? mergedText(merge, draft.choices) : markedText(conflict) })

  const acceptBoth = () => {
    if (!merge) {
      // Putting the two files one after the other is not a merge. Whoever asked
      // for both has to say how.
      editText()
      return
    }
    const both = Object.fromEntries(
      spots.map((_, index): [number, ConflictChoice] => [index, "both"])
    )
    void resolve({ mergedContent: mergedText(merge, both) })
  }

  // Paint the conflict diff with the user's appearance palette (cognia-active),
  // matching the canvas / skills editors instead of stock VS Code.
  const applyActiveTheme = useCallback(
    (monaco: typeof import("monaco-editor")) => {
      if (!resolvedTheme) return
      const variant: "light" | "dark" = resolvedTheme === "dark" ? "dark" : "light"
      const resolved = resolveActiveThemeColors({
        colorTheme: appearanceColorTheme,
        resolvedTheme: variant,
        activeCustomThemeId: appearanceActiveCustomThemeId,
        customThemes: appearanceCustomThemes,
      })
      syncCogniaActiveTheme(
        monaco as unknown as Parameters<typeof syncCogniaActiveTheme>[0],
        resolved.colors,
        variant
      )
      // Re-apply explicitly so an already-mounted editor follows a light/dark
      // toggle (see DiffViewer for the rationale).
      monaco.editor.setTheme(COGNIA_ACTIVE_THEME_ID)
    },
    [resolvedTheme, appearanceColorTheme, appearanceActiveCustomThemeId, appearanceCustomThemes]
  )

  useEffect(() => {
    if (monacoRef.current) applyActiveTheme(monacoRef.current)
  }, [applyActiveTheme])

  useEffect(() => {
    const container = containerRef.current
    if (!container || typeof ResizeObserver === "undefined") return
    let pending: ReturnType<typeof setTimeout> | null = null
    const observer = new ResizeObserver(() => {
      if (pending) clearTimeout(pending)
      pending = setTimeout(() => {
        pending = null
        editorRef.current?.layout()
      }, 60)
    })
    observer.observe(container)
    return () => {
      if (pending) clearTimeout(pending)
      observer.disconnect()
    }
  }, [])

  const options = useMemo<MonacoEditor.IStandaloneDiffEditorConstructionOptions>(
    () => ({
      readOnly: true,
      renderSideBySide: !touch,
      automaticLayout: true,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      fontSize: 13,
    }),
    [touch]
  )

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="conflict-resolver">
      <div className="flex flex-wrap items-center gap-2 border-b px-3 py-1.5">
        <span
          className={cn("mr-2 truncate text-xs font-medium", touch && "basis-full")}
          title={conflict.path}
        >
          {conflict.path}
        </span>
        <Button
          size="sm"
          variant="outline"
          className={cn("text-xs", touch ? "min-h-11 flex-1" : "h-6")}
          onClick={() => void resolve({ side: "ours" })}
          disabled={disabled}
          data-testid="accept-ours"
        >
          {oursAbsent ? t("conflicts.acceptOursDelete") : t("conflicts.acceptOurs")}
        </Button>
        <Button
          size="sm"
          variant="outline"
          className={cn("text-xs", touch ? "min-h-11 flex-1" : "h-6")}
          onClick={() => void resolve({ side: "theirs" })}
          disabled={disabled}
          data-testid="accept-theirs"
        >
          {theirsAbsent ? t("conflicts.acceptTheirsDelete") : t("conflicts.acceptTheirs")}
        </Button>
        <Button
          size="sm"
          variant="outline"
          className={cn("text-xs", touch ? "min-h-11 flex-1" : "h-6")}
          onClick={acceptBoth}
          disabled={disabled || !canMergeText || view === "text"}
          data-testid="accept-both"
        >
          {t("conflicts.acceptBoth")}
        </Button>
        {canMergeText && onResolve ? (
          <>
            {view === "text" ? (
              <Button
                size="sm"
                variant="ghost"
                className={cn("text-xs", touch ? "min-h-11" : "h-6")}
                disabled={resolving}
                onClick={() => updateDraft({ text: null })}
                data-testid="cancel-edit-merged"
              >
                {t("conflicts.dropText")}
              </Button>
            ) : (
              <>
                {merge ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    className={cn("text-xs", touch ? "min-h-11" : "h-6")}
                    aria-pressed={comparing}
                    onClick={() => setComparing((on) => !on)}
                    data-testid="conflict-compare"
                  >
                    {comparing ? t("conflicts.showSpots") : t("conflicts.compare")}
                  </Button>
                ) : null}
                <Button
                  size="sm"
                  variant="ghost"
                  className={cn("text-xs", touch ? "min-h-11" : "h-6")}
                  disabled={resolving}
                  onClick={editText}
                  data-testid="edit-merged"
                >
                  {t("conflicts.editMerged")}
                </Button>
              </>
            )}
            {merge || view === "text" ? (
              <Button
                size="sm"
                className={cn("text-xs", touch ? "min-h-11 flex-1" : "h-6")}
                disabled={disabled || unfinished}
                onClick={() =>
                  void resolve({
                    mergedContent: draft.text ?? mergedText(merge!, draft.choices),
                  })
                }
                data-testid="save-merged"
              >
                {t("conflicts.saveMerged")}
              </Button>
            ) : null}
          </>
        ) : null}
      </div>
      {draft.earlier !== null ? (
        <div
          className="flex flex-wrap items-center gap-2 border-b bg-amber-500/10 px-3 py-1.5 text-xs text-amber-800 dark:text-amber-200"
          role="status"
          data-testid="conflict-outdated-draft"
        >
          <span className="min-w-0 flex-1">{t("conflicts.outdatedDraft")}</span>
          <Button
            size="xs"
            variant="outline"
            className={cn(touch && "min-h-11 px-3")}
            onClick={() => void copy(draft.earlier ?? "")}
            data-testid="conflict-copy-draft"
          >
            {copied ? t("conflicts.copied") : t("conflicts.copyDraft")}
          </Button>
          <Button
            size="xs"
            variant="ghost"
            className={cn(touch && "min-h-11 px-3")}
            onClick={() => updateDraft({ earlier: null })}
            data-testid="conflict-drop-draft"
          >
            {t("conflicts.dropDraft")}
          </Button>
        </div>
      ) : null}
      {canMergeText && (view === "text" ? unfinished : !merge) ? (
        <div
          className="border-b bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground"
          role="status"
          data-testid="conflict-hint"
        >
          {merge ? t("conflicts.openMarkers") : t("conflicts.tooDifferent")}
        </div>
      ) : null}
      {isModifyDelete && !isBinary ? (
        <div
          className="border-b bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground"
          data-testid="conflict-modify-delete-notice"
        >
          {oursAbsent ? t("conflicts.oursDeletedNotice") : t("conflicts.theirsDeletedNotice")}
        </div>
      ) : null}
      <div ref={containerRef} className="relative min-h-0 min-w-0 flex-1 overflow-hidden">
        {isBinary ? (
          <div
            className="flex h-full items-center justify-center p-6 text-center text-sm text-muted-foreground"
            data-testid="conflict-binary-notice"
          >
            {t("conflicts.binaryNotice")}
          </div>
        ) : view === "text" ? (
          <div className="flex h-full flex-col p-3">
            <Textarea
              value={draft.text ?? ""}
              disabled={resolving}
              onChange={(e) => updateDraft({ text: e.target.value })}
              className="h-full min-h-0 flex-1 resize-none font-mono text-xs"
              aria-label={t("conflicts.editMerged")}
              data-testid="merged-content-editor"
            />
          </div>
        ) : merge && view === "spots" ? (
          <ConflictBlocksView
            key={id}
            merge={merge}
            choices={draft.choices}
            onChoose={(index, choice) =>
              updateDraft({ choices: { ...draft.choices, [index]: choice } })
            }
            disabled={disabled}
            density={density}
          />
        ) : (
          <Suspense fallback={<Spinner className="m-4 size-4" />}>
            <MonacoDiff
              original={conflict.ours}
              modified={conflict.theirs}
              language={languageFromPath(conflict.path)}
              theme={COGNIA_ACTIVE_THEME_ID}
              options={options}
              onMount={(editor, monaco) => {
                editorRef.current = editor
                guardDiffEditorModelDisposal(editor)
                monacoRef.current = monaco
                applyActiveTheme(monaco)
              }}
            />
          </Suspense>
        )}
      </div>
    </div>
  )
}
