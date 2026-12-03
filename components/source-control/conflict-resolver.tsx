"use client"

/**
 * Merge-conflict resolver: a side-by-side Monaco diff of "current" (ours) vs
 * "incoming" (theirs) for the selected conflicted file, plus accept buttons.
 * "Accept Both" sends a merged buffer (ours then theirs); the single-side
 * actions check out that stage and mark the path resolved.
 */

import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react"
import dynamic from "next/dynamic"
import type { editor as MonacoEditor } from "monaco-editor"
import { useTheme } from "next-themes"
import { useTranslations } from "next-intl"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { Textarea } from "@/components/ui/textarea"
import { configureMonacoLoader } from "@/lib/canvas/monaco-loader"
import { guardDiffEditorModelDisposal } from "@/lib/canvas/monaco-diff-disposal"
import {
  COGNIA_ACTIVE_THEME_ID,
  syncCogniaActiveTheme,
} from "@/lib/canvas/themes/cognia-active-theme"
import { resolveActiveThemeColors } from "@/lib/themes"
import { useSettingsStore } from "@/stores"
import { languageFromPath } from "@/lib/git/language-map"
import { cn } from "@/lib/utils"
import type { ConflictSide, GitConflict } from "@/types/git"

const MonacoDiff = dynamic(() => import("@monaco-editor/react").then((m) => m.DiffEditor), {
  ssr: false,
  loading: () => <Spinner className="m-4 size-4" />,
})

interface ConflictResolverProps {
  conflict: GitConflict
  onResolve?: (resolution: { mergedContent?: string; side?: ConflictSide }) => void
  /**
   * `touch` for the phone's drawer: the path gets its own line, the three
   * accept buttons share the row at a 44px tap height, and the diff renders
   * inline, since two columns of code do not fit in 375px.
   */
  density?: "compact" | "touch"
}

export function ConflictResolver({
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

  const [editingMerged, setEditingMerged] = useState(false)
  const [mergedDraft, setMergedDraft] = useState("")
  const [prevConflictKey, setPrevConflictKey] = useState(conflict.path)
  if (prevConflictKey !== conflict.path) {
    setPrevConflictKey(conflict.path)
    setEditingMerged(false)
    setMergedDraft("")
  }

  useEffect(() => {
    configureMonacoLoader()
  }, [])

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
          onClick={() => onResolve?.({ side: "ours" })}
          disabled={!onResolve}
          data-testid="accept-ours"
        >
          {oursAbsent ? t("conflicts.acceptOursDelete") : t("conflicts.acceptOurs")}
        </Button>
        <Button
          size="sm"
          variant="outline"
          className={cn("text-xs", touch ? "min-h-11 flex-1" : "h-6")}
          onClick={() => onResolve?.({ side: "theirs" })}
          disabled={!onResolve}
          data-testid="accept-theirs"
        >
          {theirsAbsent ? t("conflicts.acceptTheirsDelete") : t("conflicts.acceptTheirs")}
        </Button>
        <Button
          size="sm"
          variant="outline"
          className={cn("text-xs", touch ? "min-h-11 flex-1" : "h-6")}
          onClick={() => {
            if (!canMergeText) return
            onResolve?.({ mergedContent: mergeBoth(conflict) })
          }}
          disabled={!onResolve || !canMergeText}
          data-testid="accept-both"
        >
          {t("conflicts.acceptBoth")}
        </Button>
        {canMergeText && onResolve ? (
          editingMerged ? (
            <>
              <Button
                size="sm"
                className={cn("text-xs", touch ? "min-h-11 flex-1" : "h-6")}
                onClick={() => onResolve({ mergedContent: mergedDraft })}
                data-testid="save-merged"
              >
                {t("conflicts.saveMerged")}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                className={cn("text-xs", touch ? "min-h-11" : "h-6")}
                onClick={() => setEditingMerged(false)}
                data-testid="cancel-edit-merged"
              >
                {t("actions.cancel")}
              </Button>
            </>
          ) : (
            <Button
              size="sm"
              variant="ghost"
              className={cn("text-xs", touch ? "min-h-11" : "h-6")}
              onClick={() => {
                setMergedDraft(mergeBoth(conflict))
                setEditingMerged(true)
              }}
              data-testid="edit-merged"
            >
              {t("conflicts.editMerged")}
            </Button>
          )
        ) : null}
      </div>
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
        ) : editingMerged ? (
          <div className="flex h-full flex-col p-3">
            <Textarea
              value={mergedDraft}
              onChange={(e) => setMergedDraft(e.target.value)}
              className="h-full min-h-0 flex-1 resize-none font-mono text-xs"
              aria-label={t("conflicts.editMerged")}
              data-testid="merged-content-editor"
            />
          </div>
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

/** Split text into lines preserving trailing newline information. */
function splitLines(text: string): { lines: string[]; trailingNewline: boolean } {
  if (text.length === 0) return { lines: [], trailingNewline: false }
  const trailingNewline = text.endsWith("\n")
  const body = trailingNewline ? text.slice(0, -1) : text
  return { lines: body.split("\n"), trailingNewline }
}

/** Longest common subsequence line alignment between two string arrays. */
function lcsMatches(a: string[], b: string[]): Array<[number, number]> {
  const m = a.length
  const n = b.length
  // Fall back when files are enormous so we never allocate a huge DP table.
  if (m * n > 250_000) return []
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0))
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
    }
  }
  const matches: Array<[number, number]> = []
  let i = 0
  let j = 0
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      matches.push([i, j])
      i++
      j++
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      i++
    } else {
      j++
    }
  }
  return matches
}

/**
 * Line-level "Accept both": keeps shared unchanged lines once, applies
 * non-overlapping edits from both sides (when a common base is available), and
 * emits ours followed by theirs only for conflicting hunks.
 */
export function mergeBoth(conflict: GitConflict): string {
  if (conflict.isBinary || conflict.oursState === "binary" || conflict.theirsState === "binary") {
    throw new Error("Binary conflicts cannot be merged as text")
  }
  if (conflict.oursState === "absent") return conflict.theirs
  if (conflict.theirsState === "absent") return conflict.ours
  if (conflict.ours === conflict.theirs) return conflict.ours

  const ours = splitLines(conflict.ours)
  const theirs = splitLines(conflict.theirs)
  const trailingNewline = ours.trailingNewline || theirs.trailingNewline

  // Three-way hunk merge when a common ancestor is present.
  if (conflict.base !== null && conflict.base.length > 0) {
    const base = splitLines(conflict.base)
    const merged = mergeThreeWayLines(base.lines, ours.lines, theirs.lines)
    if (merged !== null) {
      return merged.join("\n") + (trailingNewline && merged.length > 0 ? "\n" : "")
    }
  }

  // Two-way line LCS merge: keep identical lines once, emit ours then theirs on differing spans.
  const matches = lcsMatches(ours.lines, theirs.lines)
  if (matches.length === 0) {
    const left = conflict.ours.endsWith("\n") ? conflict.ours : `${conflict.ours}\n`
    return `${left}${conflict.theirs}`
  }

  const out: string[] = []
  let oi = 0
  let ti = 0
  for (const [mo, mt] of matches) {
    while (oi < mo) out.push(ours.lines[oi++])
    while (ti < mt) out.push(theirs.lines[ti++])
    out.push(ours.lines[mo])
    oi = mo + 1
    ti = mt + 1
  }
  while (oi < ours.lines.length) out.push(ours.lines[oi++])
  while (ti < theirs.lines.length) out.push(theirs.lines[ti++])
  return out.join("\n") + (trailingNewline && out.length > 0 ? "\n" : "")
}

interface DiffEdit {
  baseStart: number
  baseEnd: number
  lines: string[]
}

function editsAgainstBase(base: string[], side: string[]): DiffEdit[] | null {
  if (base.length * side.length > 250_000) return null
  const matches = lcsMatches(base, side)
  const edits: DiffEdit[] = []
  let bi = 0
  let si = 0
  for (const [mb, ms] of matches) {
    if (bi < mb || si < ms) {
      edits.push({ baseStart: bi, baseEnd: mb, lines: side.slice(si, ms) })
    }
    bi = mb + 1
    si = ms + 1
  }
  if (bi < base.length || si < side.length) {
    edits.push({ baseStart: bi, baseEnd: base.length, lines: side.slice(si) })
  }
  return edits
}

function mergeThreeWayLines(base: string[], ours: string[], theirs: string[]): string[] | null {
  const oursEdits = editsAgainstBase(base, ours)
  const theirsEdits = editsAgainstBase(base, theirs)
  if (!oursEdits || !theirsEdits) return null

  const out: string[] = []
  let cursor = 0
  let oi = 0
  let ti = 0

  while (oi < oursEdits.length || ti < theirsEdits.length) {
    const o = oursEdits[oi]
    const th = theirsEdits[ti]
    const nextStart = Math.min(o ? o.baseStart : Infinity, th ? th.baseStart : Infinity)
    while (cursor < nextStart && cursor < base.length) {
      out.push(base[cursor++])
    }

    // Collect any overlapping cluster of edits from both sides.
    if (
      o &&
      (!th ||
        (o.baseEnd <= th.baseStart && !(o.baseStart === th.baseStart && o.baseEnd === th.baseEnd)))
    ) {
      out.push(...o.lines)
      cursor = o.baseEnd
      oi++
      continue
    }
    if (
      th &&
      (!o ||
        (th.baseEnd <= o.baseStart && !(o.baseStart === th.baseStart && o.baseEnd === th.baseEnd)))
    ) {
      out.push(...th.lines)
      cursor = th.baseEnd
      ti++
      continue
    }

    // Overlapping region: expand end until neither side overlaps further.
    let regionEnd = Math.max(o!.baseEnd, th!.baseEnd)
    const oStart = oi
    const tStart = ti
    oi++
    ti++
    let grew = true
    while (grew) {
      grew = false
      while (oi < oursEdits.length && oursEdits[oi].baseStart <= regionEnd) {
        regionEnd = Math.max(regionEnd, oursEdits[oi].baseEnd)
        oi++
        grew = true
      }
      while (ti < theirsEdits.length && theirsEdits[ti].baseStart <= regionEnd) {
        regionEnd = Math.max(regionEnd, theirsEdits[ti].baseEnd)
        ti++
        grew = true
      }
    }

    const oursChunk = reconstructSpan(base, cursor, regionEnd, oursEdits.slice(oStart, oi))
    const theirsChunk = reconstructSpan(base, cursor, regionEnd, theirsEdits.slice(tStart, ti))
    if (arraysEqual(oursChunk, theirsChunk)) {
      out.push(...oursChunk)
    } else {
      out.push(...oursChunk, ...theirsChunk)
    }
    cursor = regionEnd
  }

  while (cursor < base.length) out.push(base[cursor++])
  return out
}

function reconstructSpan(base: string[], start: number, end: number, edits: DiffEdit[]): string[] {
  const result: string[] = []
  let pos = start
  for (const edit of edits) {
    while (pos < edit.baseStart) result.push(base[pos++])
    result.push(...edit.lines)
    pos = edit.baseEnd
  }
  while (pos < end) result.push(base[pos++])
  return result
}

function arraysEqual(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i])
}
