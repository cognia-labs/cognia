import { parseMouseEvent } from "../../input/mouse"
import { usePanelClick } from "../../input/use-panel-click"
import { handleSingleLineTextKey, pasteSingleLineText } from "../../input/use-text-input-keys"
import React from "react"
import { Text, type DOMElement } from "ink"
import { useCriticalInput } from "../../input/input-router"
import { useCliLocale, useCliTranslations } from "../../i18n"
import { GIT_CAPTURE_MIB } from "../../../agent/run-git"
import { errorMessage } from "../../runtime/shared"
import { terminalFileHref } from "../../runtime/editor"
import { osc8Link, supportsHyperlinks } from "../../markdown/hyperlink"
import { diffLanguage } from "../../markdown/shiki-terminal"
import {
  gitDiffFileStats,
  gitDiffFileBody,
  type GitDiffReview,
  GitPreviewLimit,
  type GitDiffFile,
  type GitDiffScope,
} from "../../runtime/git-diff"
import { useScreenReader } from "../../render/context"
import { useTheme } from "../../theme/context"
import { computeSplitLayout, hitTestSplitPane, SplitDocumentOverlay } from "./SplitDocumentOverlay"

/** Keep one terminal row per path, including filenames with tabs/newlines. */
const scopesFor = (scope: GitDiffScope) =>
  scope === "all" ? (["staged", "unstaged", "untracked"] as const) : [scope]
const deferred = (file: GitDiffFile, scope: GitDiffScope) =>
  scopesFor(scope).some((side) => file.loadPatch?.[side])

const displayPath = (path: string) => JSON.stringify(path).slice(1, -1)

export interface GitDiffOverlayProps {
  review: GitDiffReview
  status?: "loading" | "failed"
  onClose: () => void
  onCopy?: (body: string) => void
  onRefresh?: (ignoreWhitespace?: boolean) => void
  requestedIgnoreWhitespace?: boolean
  columns?: number
  viewportRows?: number
}

/** File-oriented review reuses the pager's full source search and copy behavior. */
export function GitDiffOverlay({
  review,
  status,
  onClose,
  onCopy,
  onRefresh,
  requestedIgnoreWhitespace,
  columns = 80,
  viewportRows = 24,
}: GitDiffOverlayProps) {
  const locale = useCliLocale()
  const t = useCliTranslations("cliUiDiff")
  const theme = useTheme()
  const screenReader = useScreenReader()
  const hyperlinks = !screenReader && supportsHyperlinks()
  const toggleWhitespace = onRefresh
    ? () => onRefresh(!(requestedIgnoreWhitespace ?? review.ignoreWhitespace))
    : undefined
  const [scope, setScope] = React.useState<GitDiffScope>(review.baseRef ? "branch" : "all")
  const bodyRef = React.useRef<DOMElement | null>(null)
  const listRef = React.useRef<DOMElement | null>(null)
  const [query, setQuery] = React.useState("")
  const [searchDraft, setSearchDraft] = React.useState<string | null>(null)
  const [selectedPath, setSelectedPath] = React.useState<string | null>(null)
  const [focus, setFocus] = React.useState<"files" | "patch">("files")
  /** Review aid: files the user marked as inspected (in-memory, per session). */
  const [viewedPaths, setViewedPaths] = React.useState<ReadonlySet<string>>(new Set())
  const [hideViewed, setHideViewed] = React.useState(false)
  const scopes: GitDiffScope[] = [
    "all",
    "staged",
    "unstaged",
    "untracked",
    ...(review.baseRef ? ["branch" as const] : []),
  ]
  const scopedFiles = React.useMemo(
    () =>
      review.files.filter((file) => deferred(file, scope) || gitDiffFileBody(file, scope).trim()),
    [review, scope]
  )
  const files = React.useMemo(
    () =>
      scopedFiles.filter(
        (file) =>
          (!hideViewed || !viewedPaths.has(file.path)) &&
          file.path.toLocaleLowerCase().includes(query.toLocaleLowerCase())
      ),
    [scopedFiles, hideViewed, viewedPaths, query]
  )
  const index = Math.max(
    0,
    files.findIndex((entry) => entry.path === selectedPath)
  )
  const selectIndex = (next: number) => setSelectedPath(files[next]?.path ?? null)
  const selected = files[index]
  const layout = computeSplitLayout(columns, viewportRows, screenReader, 110)
  // A refreshed inventory invalidates the preview even for the same path.
  const visible = status !== "loading" && (layout.wide || focus === "patch")
  const request = React.useMemo(
    () => (visible && selected && deferred(selected, scope) ? { selected, scope } : null),
    [visible, selected, scope]
  )
  const [preview, setPreview] = React.useState<{
    request: NonNullable<typeof request>
    patch?: GitDiffFile
    error?: unknown
  }>()
  React.useEffect(() => {
    if (!request) return
    const controller = new AbortController()
    const { signal } = controller
    const load = async () => {
      const patch = { ...request.selected }
      for (const side of scopesFor(request.scope)) {
        const read = patch.loadPatch?.[side]
        if (read) patch[side] = await read(signal)
      }
      return patch
    }
    void load().then(
      (patch) => {
        if (!signal.aborted) setPreview({ request, patch })
      },
      (error) => {
        if (!signal.aborted) setPreview({ request, error })
      }
    )
    return () => controller.abort()
  }, [request])
  const result = request && preview?.request === request ? preview : undefined
  const file = result?.patch ?? selected
  const previewNotice =
    request && !result?.patch
      ? !result
        ? t("previewPending")
        : result.error instanceof GitPreviewLimit
          ? t("previewLimit", { limit: GIT_CAPTURE_MIB, path: displayPath(selected.path) })
          : t("previewError", {
              path: displayPath(selected.path),
              error: errorMessage(result.error),
            })
      : undefined
  const listRows = Math.max(1, viewportRows - 6)
  const start = Math.floor(index / listRows) * listRows
  const scopeLabel = t(scope, { ref: review.baseRef ?? "" })

  const handleMouse = usePanelClick({
    boxRef: listRef,
    headerRows: 1,
    borderRows: screenReader ? 0 : 1,
    hasAboveMore: false,
    visibleCount: Math.min(listRows, files.length - start),
    onPick: (offset) => {
      selectIndex(start + offset)
      setFocus(layout.wide ? "files" : "patch")
    },
    onWheel: (dir) =>
      selectIndex(Math.max(0, Math.min(files.length - 1, index + (dir === "up" ? -1 : 1)))),
  })
  const statsByPath = React.useMemo(
    () => new Map(review.files.map((entry) => [entry.path, gitDiffFileStats(entry, scope)])),
    [review, scope]
  )
  const diffSections = React.useMemo(() => {
    if (!file || screenReader || file.untrackedDirectory) return
    const selected = scope === "all" ? (["staged", "unstaged", "untracked"] as const) : [scope]
    return selected
      .map((side) => ({
        label:
          scope === "all"
            ? t(
                side === "staged"
                  ? "sectionStaged"
                  : side === "unstaged"
                    ? "sectionUnstaged"
                    : "sectionUntracked"
              )
            : undefined,
        body: file[side] ?? "",
        pathLabel: displayPath(file.path),
        localPath: file.localPath,
        lineLinks: side === "unstaged" || side === "untracked",
      }))
      .filter((section) => section.body.trim())
  }, [file, scope, screenReader, t])
  const stats = React.useMemo(
    () =>
      file && result?.patch
        ? gitDiffFileStats(file, scope)
        : file && !request
          ? statsByPath.get(file.path)
          : undefined,
    [file, result, scope, request, statsByPath]
  )

  useCriticalInput(
    (input, key) => {
      if (handleMouse(input)) return
      if (searchDraft !== null) {
        if (key.escape) return setSearchDraft(null)
        if (key.return) {
          setQuery(searchDraft.trim())
          setSelectedPath(null)
          setSearchDraft(null)
          return
        }
        handleSingleLineTextKey(input, key, searchDraft, { onChange: setSearchDraft })
        return
      }
      if (!key.ctrl && !key.meta && input === "w") return toggleWhitespace?.()
      if (key.ctrl && input === "r") return onRefresh?.()
      if (focus === "files" && input === "/") return setSearchDraft(query)
      if (focus === "files" && input === "x" && file) {
        const next = new Set(viewedPaths)
        const marking = !next.has(file.path)
        if (marking) next.add(file.path)
        else next.delete(file.path)
        setViewedPaths(next)
        if (marking) {
          // Advance to the next unviewed file in O(N) without O(N²) files.indexOf.
          let after: (typeof files)[number] | undefined
          for (let i = index + 1; i < files.length; i += 1) {
            const candidate = files[i]!
            if (candidate.path !== file.path && !next.has(candidate.path)) {
              after = candidate
              break
            }
          }
          const fallback =
            after ??
            files.find((candidate) => candidate.path !== file.path && !next.has(candidate.path))
          setSelectedPath(fallback?.path ?? null)
        } else if (hideViewed && files.length <= 1) {
          setSelectedPath(null)
        }
        return
      }
      if (focus === "files" && input === "X") {
        setHideViewed((value) => !value)
        if (!hideViewed && file && viewedPaths.has(file.path)) {
          setSelectedPath(files.find((f) => !viewedPaths.has(f.path))?.path ?? null)
        }
        return
      }
      if (focus === "files" && key.escape && query) {
        setQuery("")
        setSelectedPath(null)
        return
      }
      if (key.ctrl && (key.leftArrow || key.rightArrow)) {
        const next =
          (scopes.indexOf(scope) + (key.rightArrow ? 1 : -1) + scopes.length) % scopes.length
        setScope(scopes[next])
        setSelectedPath(null)
        return
      }
      if (key.tab) return setFocus(focus === "files" && file ? "patch" : "files")
      if (key.escape || input === "q") return onClose()
      if (input === "r") return onRefresh?.()
      if (key.downArrow) selectIndex(Math.max(0, Math.min(index + 1, files.length - 1)))
      if (key.upArrow) selectIndex(Math.max(0, index - 1))
      if (key.pageDown) selectIndex(Math.max(0, Math.min(files.length - 1, index + listRows)))
      if (key.pageUp) selectIndex(Math.max(0, index - listRows))
      if (input === "g") setSelectedPath(null)
      if (input === "G") selectIndex(Math.max(0, files.length - 1))
      if (key.return && file) setFocus("patch")
    },
    {
      shouldHandle: (input, key) => {
        const mouse = parseMouseEvent(input)
        if (mouse && layout.wide) {
          return hitTestSplitPane(input, bodyRef, layout) === "left"
        }
        return (
          searchDraft !== null ||
          focus === "files" ||
          !file ||
          key.tab ||
          Boolean(key.ctrl && (key.leftArrow || key.rightArrow || input === "r"))
        )
      },
      // Only the file search takes pasted text; otherwise the patch pane below
      // gets it (its own search field), and no review shortcut ever does.
      onPaste: (text) => {
        if (searchDraft === null) return false
        pasteSingleLineText(text, searchDraft, { onChange: setSearchDraft })
        return true
      },
    }
  )

  return (
    <SplitDocumentOverlay
      title={
        <>
          {t("title")} · {review.ignoreWhitespace ? t("ignoringWhitespace") + " · " : ""}
          {scopeLabel} ·{" "}
          {status && !review.files.length
            ? t(status)
            : t(files.length === 1 ? "file" : "files", { count: files.length })}
          {stats
            ? ` · ${t("selectedFile")} +${stats.additions} −${stats.deletions} · ${file?.untrackedDirectory ? t("directory") : stats.binary ? t("binary") : t("hunks", { count: stats.hunks })}`
            : ""}
          {viewedPaths.size > 0 ? ` · ${t("viewedCount", { count: viewedPaths.size })}` : ""}
        </>
      }
      footer={
        <>
          {onRefresh
            ? t(review.ignoreWhitespace ? "showWhitespace" : "ignoreWhitespace") + " · "
            : ""}
          {t(focus === "files" ? "navigation" : "detailNavigation")}
          {focus === "files" && onRefresh ? ` · ${t("refresh")}` : ""}
          {focus === "files" && file
            ? ` · ${t("markViewed")} · ${t(hideViewed ? "showViewed" : "hideViewed")}`
            : ""}
        </>
      }
      layout={layout}
      viewportRows={viewportRows}
      focus={focus === "files" ? "left" : "right"}
      hasRightPane={Boolean(file)}
      bodyRef={bodyRef}
      leftRef={listRef}
      leftBorderUnfocused={theme.border}
      left={
        <>
          <Text color={theme.muted} wrap="truncate-end">
            {searchDraft !== null
              ? t("pathSearch", { query: searchDraft })
              : t("pathFilter", { query: query || t("allPaths") })}
          </Text>
          {files.length === 0 && (
            <Text color={theme.muted}>
              {t(status && !review.files.length ? status : query ? "noMatches" : "empty")}
            </Text>
          )}
          {files.slice(start, start + listRows).map((entry, offset) => {
            const isSelected = start + offset === index
            const isViewed = viewedPaths.has(entry.path)
            return (
              <Text
                key={entry.path}
                color={isSelected ? theme.accent : undefined}
                dimColor={isViewed && !isSelected}
                wrap="truncate-middle"
              >
                {isSelected ? "› " : isViewed ? "✓ " : "  "}
                {hyperlinks && entry.localPath
                  ? osc8Link(terminalFileHref(entry.localPath), displayPath(entry.path), true)
                  : displayPath(entry.path)}
                {entry.untrackedDirectory
                  ? `  ${t("directory")}`
                  : deferred(entry, scope)
                    ? isSelected && result?.patch && stats
                      ? `  +${stats.additions} −${stats.deletions}`
                      : ""
                    : `  +${statsByPath.get(entry.path)!.additions} −${statsByPath.get(entry.path)!.deletions}`}
              </Text>
            )
          })}
          {(!status || review.files.length > 0) && (
            <Text color={theme.muted} wrap="truncate-end">
              {t("pages", {
                page: files.length ? Math.floor(index / listRows) + 1 : 0,
                pages: Math.ceil(files.length / listRows),
                shown: files.length,
                total: scopedFiles.length,
              })}
            </Text>
          )}
        </>
      }
      documentKey={file ? `${scope}:${file.path}` : undefined}
      document={
        file
          ? {
              title: displayPath(file.path),
              body: previewNotice ?? gitDiffFileBody(file, scope, locale),
              format: screenReader || previewNotice ? "text" : "diff",
              lang: screenReader ? "diff" : diffLanguage(file.path),
              diffSections: previewNotice ? undefined : diffSections,
              onToggleWhitespace: toggleWhitespace,
              onCopy: previewNotice ? undefined : onCopy,
              onClose: () => setFocus("files"),
            }
          : undefined
      }
    />
  )
}
