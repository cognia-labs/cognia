import fs from "node:fs"
import path from "node:path"
import { useCliTranslations } from "../i18n"
import React, { useEffect, useMemo, useState } from "react"
import { Box, Text } from "ink"

import { SelectList } from "./SelectList"
import { moveIndex } from "./select-list-state"
import { shortenCwd } from "../format/usage"
import { useModalInput } from "../input/input-router"
import { useTheme } from "../theme/context"

/** Lists the sub-directories of `dir` (absolute). Defaults to async real fs. */
export type ListDirs = (dir: string) => string[]

async function realListDirsAsync(dir: string): Promise<string[]> {
  const entries = await fs.promises.readdir(dir, { withFileTypes: true })
  const out: string[] = []
  for (const entry of entries) {
    if (entry.isDirectory()) {
      out.push(entry.name)
    } else if (entry.isSymbolicLink()) {
      try {
        if ((await fs.promises.stat(path.join(dir, entry.name))).isDirectory()) {
          out.push(entry.name)
        }
      } catch {
        // Ignore broken symlinks.
      }
    }
  }
  return out
}

const CONFIRM = "\u0000confirm"
const UP = "\u0000up"

export function FolderPicker({
  initialDir,
  onConfirm,
  onCancel,
  listDirs,
  width,
  maxRows,
}: {
  initialDir: string
  onConfirm: (dir: string) => void
  onCancel: () => void
  listDirs?: ListDirs
  /** Terminal columns so the picker spans the full width. */
  width?: number | string
  /** Row budget so a folder with many children scrolls instead of overflowing. */
  maxRows?: number
}) {
  const theme = useTheme()
  const t = useCliTranslations("cliUiStartup")
  const [dir, setDir] = useState(() => path.resolve(initialDir))
  const [cursor, setCursor] = useState({ value: CONFIRM, index: 0 })
  const [selectionError, setSelectionError] = useState<{ path: string; message: string } | null>(
    null
  )
  const [filterMode, setFilterMode] = useState(false)
  const [filterQuery, setFilterQuery] = useState("")

  const [expanded, setExpanded] = useState<Set<string>>(() => new Set())
  const [showHidden, setShowHidden] = useState(false)
  const [revision, setRevision] = useState(0)
  // Async directory cache when using the real filesystem (avoids blocking render on
  // large or networked mounts, P07). When tests inject sync `listDirs`, read directly.
  const [asyncCache, setAsyncCache] = useState<{
    entries: Map<string, string[]>
    errors: Map<string, string>
  }>(() => ({ entries: new Map(), errors: new Map() }))

  useEffect(() => {
    if (listDirs) return
    let cancelled = false
    const dirsToRead = [dir, ...expanded]
    void Promise.all(
      dirsToRead.map(async (target) => {
        try {
          const names = await realListDirsAsync(target)
          return { target, names, error: null as string | null }
        } catch (err) {
          return {
            target,
            names: [] as string[],
            error: err instanceof Error ? err.message : String(err),
          }
        }
      })
    ).then((results) => {
      if (cancelled) return
      const entries = new Map<string, string[]>()
      const errors = new Map<string, string>()
      for (const r of results) {
        if (r.error) errors.set(r.target, r.error)
        else entries.set(r.target, r.names)
      }
      setAsyncCache({ entries, errors })
    })
    return () => {
      cancelled = true
    }
  }, [dir, expanded, listDirs, revision])

  const tree = useMemo(() => {
    void revision
    const entries: { value: string; label: string; parent?: string; name?: string }[] = [
      { value: CONFIRM, label: t("useFolder") },
    ]
    const errors = new Map<string, string>()
    if (path.dirname(dir) !== dir) entries.push({ value: UP, label: ".." })
    const normalizedFilter = filterQuery.trim().toLowerCase()
    function append(parent: string, depth: number) {
      try {
        let rawNames: string[]
        if (listDirs) {
          rawNames = listDirs(parent)
        } else {
          const err = asyncCache.errors.get(parent)
          if (err) {
            errors.set(parent, err)
            return
          }
          rawNames = asyncCache.entries.get(parent) ?? []
        }
        const names = rawNames
          .filter(
            (name) =>
              (showHidden || !name.startsWith(".")) &&
              path.basename(name) === name &&
              name !== "." &&
              name !== ".." &&
              (!normalizedFilter || name.toLowerCase().includes(normalizedFilter))
          )
          .sort((a, b) => a.localeCompare(b))
        for (const name of names) {
          const value = path.join(parent, name)
          entries.push({
            value,
            parent,
            name,
            label: `${"  ".repeat(depth)}${expanded.has(value) ? "▾" : "▸"} ${name}/`,
          })
          if (expanded.has(value)) append(value, depth + 1)
        }
      } catch (error) {
        errors.set(parent, error instanceof Error ? error.message : String(error))
      }
    }
    append(dir, 0)
    return { entries, errors }
  }, [dir, listDirs, asyncCache, expanded, showHidden, revision, filterQuery, t])
  const rows = tree.entries
  const matchedIndex = rows.findIndex((row) => row.value === cursor.value)
  const index = matchedIndex >= 0 ? matchedIndex : Math.min(cursor.index, rows.length - 1)
  const selected = rows[index]
  const selectIndex = (next: number) => {
    const clamped = Math.max(0, Math.min(next, rows.length - 1))
    setCursor({ value: rows[clamped].value, index: clamped })
    setSelectionError(null)
  }
  const selectedDir =
    selected?.value === UP
      ? path.dirname(dir)
      : selected?.value === CONFIRM
        ? dir
        : (selected?.value ?? dir)
  const error =
    (selectionError?.path === selectedDir ? selectionError.message : undefined) ??
    tree.errors.get(selectedDir) ??
    tree.errors.get(dir)

  const navigateTo = (next: string) => {
    const target = path.resolve(next)
    setDir(target)
    setFilterMode(false)
    setFilterQuery("")
    setExpanded(new Set())
    setSelectionError(null)
    // Keep the directory we just left highlighted when browsing its parent.
    setCursor({ value: target !== dir && path.dirname(dir) === target ? dir : CONFIRM, index: 0 })
    if (path.basename(dir).startsWith(".")) setShowHidden(true)
  }
  const onSelect = (i: number) => {
    // Direct path jump when the user typed/pasted a path containing `/` or `\` (P07).
    const trimmedFilter = filterQuery.trim()
    if (trimmedFilter && (trimmedFilter.includes("/") || trimmedFilter.includes("\\"))) {
      const candidate = path.resolve(dir, trimmedFilter)
      if (!listDirs) {
        try {
          if (fs.statSync(candidate).isDirectory()) {
            navigateTo(candidate)
            return
          }
        } catch {
          // Fall through to normal selection.
        }
      }
    }
    const row = rows[i]
    if (!row) return
    if (row.value === UP) navigateTo(path.dirname(dir))
    else {
      const target = row.value === CONFIRM ? dir : row.value
      if (!listDirs) {
        try {
          if (!fs.statSync(target).isDirectory()) throw new Error(t("folderNotDirectory"))
          fs.accessSync(target, fs.constants.R_OK | fs.constants.X_OK)
        } catch (error) {
          setSelectionError({
            path: target,
            message: error instanceof Error ? error.message : String(error),
          })
          return
        }
      }
      onConfirm(target)
    }
  }

  // Navigation handled here is disjoint from SelectList's arrows/Enter/Escape.
  // Pressing `/` enters live filter / direct-path entry mode so `.` (toggle hidden)
  // and `r` (refresh) keep working seamlessly in normal browsing mode (P07).
  useModalInput(
    (input, key) => {
      if (filterMode) {
        if (key.escape) {
          setFilterMode(false)
          setFilterQuery("")
        }
        return
      }
      if (input === "/") {
        setFilterMode(true)
        setFilterQuery("")
        setSelectionError(null)
      } else if (input === ".") {
        setShowHidden((value) => !value)
        setSelectionError(null)
      } else if (input === "r") {
        // Preserve the selected path even if preceding siblings were added or removed.
        setCursor({ value: selected.value, index })
        setRevision((value) => value + 1)
        setSelectionError(null)
      } else if (key.backspace) navigateTo(path.dirname(dir))
      else if (key.rightArrow && selected?.parent) {
        if (expanded.has(selected.value)) {
          if (rows[index + 1]?.parent === selected.value) selectIndex(index + 1)
        } else setExpanded((current) => new Set(current).add(selected.value))
      } else if (key.leftArrow) {
        if (selected?.parent && expanded.has(selected.value)) {
          setExpanded((current) => {
            const next = new Set(current)
            next.delete(selected.value)
            return next
          })
        } else if (selected?.parent && selected.parent !== dir) {
          selectIndex(rows.findIndex((row) => row.value === selected.parent))
        } else if (selected?.parent) selectIndex(0)
        else navigateTo(path.dirname(dir))
      }
    },
    {
      shouldHandle: (input, key) =>
        filterMode
          ? Boolean(key.escape)
          : key.leftArrow ||
            key.rightArrow ||
            key.backspace ||
            (!key.ctrl && !key.meta && (input === "." || input === "r" || input === "/")),
    }
  )

  return (
    <Box flexDirection="column" width={width}>
      <Text color={theme.muted} wrap="truncate-middle">
        {t("workingDirectory", {
          path: shortenCwd(selectedDir, typeof width === "number" ? Math.max(10, width - 24) : 60),
        })}
      </Text>
      {error ? (
        <Text color={theme.warning} wrap="truncate-end">
          {t("folderReadError", { error })}
        </Text>
      ) : null}
      <SelectList
        footerHint={t("treeHint", { hidden: t(showHidden ? "hiddenShown" : "hiddenHidden") })}
        title={t("chooseFolder")}
        items={rows.map((r) => ({ label: r.label }))}
        index={index}
        query={filterMode ? filterQuery : undefined}
        searchRowVisible={filterMode}
        searchPlaceholder={t("filterPlaceholder")}
        onQueryChange={filterMode ? setFilterQuery : undefined}
        width={width}
        maxRows={maxRows === undefined ? undefined : Math.max(1, maxRows - 1 - (error ? 1 : 0))}
        onMove={(delta) => selectIndex(moveIndex(index, delta, rows.length))}
        onSelect={onSelect}
        onCancel={
          filterMode
            ? () => {
                setFilterMode(false)
                setFilterQuery("")
              }
            : onCancel
        }
      />
    </Box>
  )
}
