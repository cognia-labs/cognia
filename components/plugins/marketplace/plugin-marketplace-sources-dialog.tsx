"use client"

// Manage GitHub "marketplace repo" sources (Claude-Code-style plugin
// dispatch). Add a repo that ships a marketplace.json catalog; its plugins
// then appear in the browse grid.
//
// Container only: it owns the input/preview state machine, the hook, the
// GitHub calls and the toasts. Everything visual lives in
// `sources/sources-dialog-view.tsx` — see the comment there for why the split
// is load-bearing rather than decorative.

import { useState } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import { openUrl } from "@/lib/native/opener"
import { useGithubMarketplaceSources } from "@/hooks/plugins/use-github-marketplace-sources"
import { githubRepoUrl, parseGithubPluginRef } from "@/lib/plugin/package/github-source"
import { sourceFailureCode, type MarketplaceCatalog } from "@/lib/plugin/package/github-marketplace"
import { RECOMMENDED_MARKETPLACE_SOURCES } from "@/lib/plugin/package/recommended-marketplace-sources"
import type { PluginMarketplaceSourceRow } from "@/lib/db/plugin-types"

import { PluginMarketplaceSourcesDialogView } from "./sources/sources-dialog-view"
import type { SourcePreviewState } from "./sources/sources-dialog-view"
import type { MarketplaceSourceItem, SourceSyncState } from "./sources/types"

interface Props {
  open: boolean
  onOpenChange: (open: boolean) => void
}

/** `owner/repo[@ref]` for display, or null when the input can't be parsed yet. */
function resolveRef(input: string): string | null {
  const trimmed = input.trim()
  if (!trimmed) return null
  try {
    const ref = parseGithubPluginRef(trimmed)
    return `${ref.owner}/${ref.repo}${ref.ref ? `@${ref.ref}` : ""}`
  } catch {
    return null
  }
}

/** Best-effort repo URL; falls back to a search-free github.com root. */
function rowRepoUrl(row: PluginMarketplaceSourceRow): string {
  try {
    return githubRepoUrl(parseGithubPluginRef(row.repoRef))
  } catch {
    return "https://github.com"
  }
}

/**
 * Row + in-flight state → the row's sync status.
 *
 * `lastError` outranks `lastSyncedAt`: a source that synced yesterday and
 * failed this morning is failing, and showing yesterday's healthy count as the
 * headline would bury the thing the user needs to act on.
 *
 * A failure the catalog reader knows by code (most often "no catalog found",
 * which a recommended repository shows until its catalog is published) is
 * worded in the person's language; anything else is shown as it was recorded.
 */
function toSyncState(
  row: PluginMarketplaceSourceRow,
  syncing: boolean,
  describe: (message: string) => string
): SourceSyncState {
  if (syncing) return { kind: "syncing" }
  if (row.lastError)
    return { kind: "error", message: describe(row.lastError), lastSyncedAt: row.lastSyncedAt }
  if (row.lastSyncedAt !== undefined && row.pluginCount !== undefined) {
    return { kind: "ok", pluginCount: row.pluginCount, lastSyncedAt: row.lastSyncedAt }
  }
  return { kind: "never" }
}

export function PluginMarketplaceSourcesDialog({ open, onOpenChange }: Props) {
  const t = useTranslations("plugins.marketplaceSources")
  const { sources, syncingIds, preview, commitPreview, subscribe, remove, refresh, refreshSource } =
    useGithubMarketplaceSources()
  const describeFailure = (message: string) => {
    const code = sourceFailureCode(message)
    return code ? t(`catalogError.${code}` as never) : message
  }

  const [input, setInput] = useState("")
  const [previewState, setPreviewState] = useState<SourcePreviewState>({ kind: "idle" })
  const [adding, setAdding] = useState(false)
  const [refreshingAll, setRefreshingAll] = useState(false)
  const [busyRecommendedRef, setBusyRecommendedRef] = useState<string | null>(null)
  // The catalog behind the current preview, kept so confirming costs no second
  // fetch — the whole point of previewing is that we already paid for it.
  const [previewCatalog, setPreviewCatalog] = useState<MarketplaceCatalog | null>(null)

  const items: MarketplaceSourceItem[] = sources.map((row) => ({
    id: row.id,
    name: row.name,
    repoRef: row.repoRef,
    repoUrl: rowRepoUrl(row),
    sync: toSyncState(row, syncingIds.has(row.id), describeFailure),
  }))
  const addedIds = new Set(sources.map((s) => s.id))

  const dismissPreview = () => {
    setPreviewState({ kind: "idle" })
    setPreviewCatalog(null)
  }

  const handleInputChange = (value: string) => {
    setInput(value)
    // Any preview on screen described the previous text; keeping it while the
    // user edits would let them confirm a source they are no longer looking at.
    if (previewState.kind !== "idle") dismissPreview()
  }

  const runPreview = async () => {
    const trimmed = input.trim()
    if (!trimmed) {
      setPreviewState({ kind: "error", message: t("emptyError") })
      return
    }
    setPreviewState({ kind: "loading" })
    setPreviewCatalog(null)
    try {
      const catalog = await preview(trimmed)
      setPreviewCatalog(catalog)
      setPreviewState({
        kind: "ready",
        preview: {
          id: catalog.id,
          name: catalog.name,
          owner: catalog.owner,
          catalogPath: catalog.catalogPath,
          repoUrl: catalog.repoUrl,
          alreadyAdded: addedIds.has(catalog.id),
          entries: [
            ...catalog.entries.map(({ id, name, version, description }) => ({
              id,
              name,
              version,
              description,
            })),
            ...(catalog.cogpacks ?? []).map(({ id, name, version = "", description }) => ({
              id,
              name,
              version,
              description,
              kind: "cogpack" as const,
            })),
          ],
        },
      })
    } catch (err) {
      setPreviewState({
        kind: "error",
        message: t("fetchError", {
          message: describeFailure(err instanceof Error ? err.message : String(err)),
        }),
      })
    }
  }

  const confirmAdd = async () => {
    if (!previewCatalog) return
    setAdding(true)
    try {
      await commitPreview(input.trim(), previewCatalog)
      setInput("")
      dismissPreview()
    } catch (err) {
      setPreviewState({
        kind: "error",
        message: t("addError", { message: err instanceof Error ? err.message : String(err) }),
      })
    } finally {
      setAdding(false)
    }
  }

  /**
   * One click subscribes: the row is saved first and its first sync records
   * what it found. A recommended repository whose catalog is not published yet
   * stays listed with "no catalog found" and starts listing on a later sync,
   * instead of the button refusing until then.
   */
  const addRecommended = async (repoRef: string) => {
    setBusyRecommendedRef(repoRef)
    try {
      await subscribe(repoRef)
    } catch (err) {
      // No preview card is on screen for this path, so the error has nowhere
      // inline to live.
      toast.error(t("addError", { message: err instanceof Error ? err.message : String(err) }))
    } finally {
      setBusyRecommendedRef(null)
    }
  }

  const refreshAll = async () => {
    setRefreshingAll(true)
    try {
      await refresh()
    } finally {
      setRefreshingAll(false)
    }
  }

  return (
    <PluginMarketplaceSourcesDialogView
      open={open}
      onOpenChange={onOpenChange}
      input={input}
      onInputChange={handleInputChange}
      resolvedRef={resolveRef(input)}
      previewState={previewState}
      onPreview={() => void runPreview()}
      onDismissPreview={dismissPreview}
      onConfirmAdd={() => void confirmAdd()}
      adding={adding}
      sources={items}
      onRefreshAll={() => void refreshAll()}
      refreshingAll={refreshingAll}
      onRefreshSource={(id) => void refreshSource(id)}
      onRemoveSource={(id) => void remove(id)}
      onOpenRepo={(url) => void openUrl(url)}
      recommended={RECOMMENDED_MARKETPLACE_SOURCES}
      busyRecommendedRef={busyRecommendedRef}
      onAddRecommended={(repoRef) => void addRecommended(repoRef)}
    />
  )
}
