"use client"

import { useEffect, useMemo, useState, useSyncExternalStore } from "react"
import Link from "next/link"
import { useTranslations } from "next-intl"
import {
  ExternalLinkIcon,
  FolderOpenIcon,
  GlobeIcon,
  Loader2Icon,
  RadioIcon,
  SearchIcon,
  TerminalIcon,
  XIcon,
} from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { cn } from "@/lib/utils"
import { isTauri } from "@/lib/tauri"
import type { McpPreset } from "@/lib/mcp/presets"
import {
  getExternalServiceCatalogRevision,
  listExternalServices,
  subscribeExternalServiceCatalog,
} from "@/lib/external-services/catalog"
import { listMcpPresetCatalog } from "@/lib/mcp/preset-catalog"
import { searchRegistry } from "@/lib/mcp/registry/client"
import { externalServicesHref } from "@/lib/settings/deep-link"
import { useChatStore } from "@/stores/chat"
import type { McpTransport } from "@cognia/agent-config-types"

interface Props {
  existingNames: string[]
  onPresetSelected: (preset: McpPreset, values: Record<string, string>) => void
  /** Navigate directly to an already-added preset in My Servers. */
  onManageExisting?: (presetId: string) => void
  /** Desktop-only shortcut to open the workspace `.mcp.json` / agent import dialog. */
  onOpenWorkspaceImport?: (detectedCwd?: string) => void
  /**
   * Catalog id to land on, from the `?preset=` deep link that the Discover
   * preset inspector emits. Seeds the search box so the card is visible, and
   * opens its configure step when it has fields to fill.
   */
  initialPresetId?: string
}

/** Debounce before hitting the network, so typing doesn't fire a request a key. */
const REGISTRY_DEBOUNCE_MS = 350
/** Below this, a query matches too much of the registry to be useful. */
const REGISTRY_MIN_QUERY = 2

interface RegistryState {
  presets: McpPreset[]
  loading: boolean
  failed: boolean
  searched: boolean
  active: boolean
}

interface WorkspaceMcpProbe {
  cwd: string
  unimportedNames: string[]
}

function useRegistrySearch(query: string, activeTag: string | null): RegistryState {
  const q = query.trim()
  const active = !activeTag && q.length >= REGISTRY_MIN_QUERY
  const [result, setResult] = useState<{
    query: string
    presets: McpPreset[]
    failed: boolean
  } | null>(null)

  useEffect(() => {
    if (!active) return
    const controller = new AbortController()
    const timer = setTimeout(() => {
      searchRegistry({ search: q, limit: 30, signal: controller.signal })
        .then((res) => {
          if (!controller.signal.aborted) {
            setResult({ query: q, presets: res.presets, failed: false })
          }
        })
        .catch(() => {
          if (!controller.signal.aborted) setResult({ query: q, presets: [], failed: true })
        })
    }, REGISTRY_DEBOUNCE_MS)

    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [q, active])

  const fresh = result && result.query === q ? result : null
  return {
    presets: fresh?.presets ?? [],
    failed: fresh?.failed ?? false,
    loading: active && !fresh,
    searched: !!fresh,
    active,
  }
}

/**
 * Probes the active workspace's `.mcp.json` (on desktop) via the same effective
 * cwd chain `resolveSendOptions` uses (session → active workspace → character →
 * app default), returning the path and names of servers not yet configured.
 */
function useWorkspaceMcpDetection(
  enabled: boolean,
  existingNames: readonly string[]
): WorkspaceMcpProbe | null {
  const activeSessionId = useChatStore((s) => s.activeSessionId)
  const [raw, setRaw] = useState<{ cwd: string; draftNames: string[] } | null>(null)

  useEffect(() => {
    if (!enabled || !isTauri()) return
    let cancelled = false
    void (async () => {
      try {
        const [{ getSession }, { resolveEffectiveCwdForSession }, { previewProjectMcpImport }] =
          await Promise.all([
            import("@/lib/db/sessions"),
            import("@/lib/chat/session-effective-cwd"),
            import("@/lib/mcp/agent-config-sync"),
          ])
        const session = activeSessionId ? await getSession(activeSessionId).catch(() => null) : null
        const cwd = await resolveEffectiveCwdForSession(session)
        if (cancelled || !cwd) return
        const preview = await previewProjectMcpImport(cwd)
        if (cancelled) return
        if (preview.exists && !preview.parseError && preview.drafts.length > 0) {
          setRaw({ cwd, draftNames: preview.drafts.map((d) => d.name) })
        } else {
          setRaw(null)
        }
      } catch {
        if (!cancelled) setRaw(null)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [enabled, activeSessionId])

  return useMemo(() => {
    if (!raw) return null
    const existingSet = new Set(existingNames.map((n) => n.toLowerCase()))
    const unimportedNames = raw.draftNames.filter((name) => !existingSet.has(name.toLowerCase()))
    if (unimportedNames.length === 0) return null
    return { cwd: raw.cwd, unimportedNames }
  }, [raw, existingNames])
}

function seedFieldValues(preset: McpPreset): Record<string, string> {
  const initial: Record<string, string> = {}
  const env = (preset.config.env as Record<string, string> | undefined) ?? {}
  const headers = (preset.config.headers as Record<string, string> | undefined) ?? {}
  const presetUrl = typeof preset.config.url === "string" ? preset.config.url : ""
  for (const f of preset.fields) {
    if (f.placement === "env") initial[f.key] = env[f.key] ?? ""
    else if (f.placement === "header") initial[f.key] = headers[f.key] ?? ""
    else if (f.placement === "url") initial[f.key] = presetUrl
    else initial[f.key] = ""
  }
  return initial
}

function TransportBadgeIcon({ transport }: { transport: McpTransport }) {
  if (transport === "stdio") return <TerminalIcon className="size-3.5" aria-hidden />
  if (transport === "sse") return <RadioIcon className="size-3.5" aria-hidden />
  return <GlobeIcon className="size-3.5" aria-hidden />
}

/**
 * The MCP preset & discovery tab: real active-workspace `.mcp.json` detection
 * banner on desktop, unified search + tag chips, curated presets, and official
 * MCP Registry v0.1 search results.
 */
export function McpPresetGrid({
  existingNames,
  onPresetSelected,
  onManageExisting,
  onOpenWorkspaceImport,
  initialPresetId,
}: Props) {
  const t = useTranslations("mcp.gallery")
  const tList = useTranslations("mcp.list")
  // A plugin's services register after its presets, and both change under an
  // open gallery when a plugin is switched on or off.
  const serviceCatalogRevision = useSyncExternalStore(
    subscribeExternalServiceCatalog,
    getExternalServiceCatalogRevision,
    getExternalServiceCatalogRevision
  )
  const catalog = useMemo(() => {
    void serviceCatalogRevision
    return listMcpPresetCatalog(listExternalServices()).map((preset) =>
      preset.id === "treg" ? { ...preset, description: t("tregDescription") } : preset
    )
  }, [t, serviceCatalogRevision])

  const deepLinked = initialPresetId
    ? (catalog.find((entry) => entry.id === initialPresetId) ?? null)
    : null
  // A link to a managed preset lands on its card, which leads to the service.
  const configurableDeepLink =
    deepLinked && deepLinked.fields.length > 0 && !deepLinked.managedService ? deepLinked : null

  const [selected, setSelected] = useState<McpPreset | null>(configurableDeepLink)
  const [values, setValues] = useState<Record<string, string>>(() =>
    configurableDeepLink ? seedFieldValues(configurableDeepLink) : {}
  )
  const [query, setQuery] = useState(deepLinked?.name ?? "")
  const [activeTag, setActiveTag] = useState<string | null>(null)

  const workspaceProbe = useWorkspaceMcpDetection(Boolean(onOpenWorkspaceImport), existingNames)

  const allTags = useMemo(() => {
    const set = new Set<string>()
    for (const p of catalog) {
      for (const tag of p.tags ?? []) set.add(tag)
    }
    return Array.from(set).sort()
  }, [catalog])

  const presets = useMemo(() => {
    const q = query.trim().toLowerCase()
    return catalog.filter((p) => {
      if (activeTag && !(p.tags ?? []).includes(activeTag)) return false
      if (!q) return true
      const haystack = [p.name, p.description, p.id, ...(p.tags ?? [])].join(" ").toLowerCase()
      return haystack.includes(q)
    })
  }, [catalog, query, activeTag])

  const registry = useRegistrySearch(query, activeTag)

  const nameTaken = selected ? existingNames.includes(selected.id.toLowerCase()) : false

  const handlePick = (preset: McpPreset) => {
    if (preset.fields.length === 0 && !preset.managedService) {
      onPresetSelected(preset, {})
      return
    }
    setSelected(preset)
    setValues(seedFieldValues(preset))
  }

  const handleSubmit = () => {
    if (!selected) return
    onPresetSelected(selected, values)
    setSelected(null)
    setValues({})
  }

  if (selected) {
    return (
      <div className="space-y-3" data-testid="mcp-preset-configure">
        <div>
          <h3 className="text-sm font-medium">{t("configureTitle", { name: selected.name })}</h3>
          <p className="text-xs text-muted-foreground">{selected.description}</p>
        </div>
        {selected.managedService && (
          <p
            className="rounded-md border bg-muted/60 p-2 text-xs text-muted-foreground"
            data-testid="mcp-preset-copy-note"
          >
            {t("copyNote", { name: selected.name })}
          </p>
        )}
        {nameTaken && (
          <p className="rounded-md border border-amber-500/30 bg-amber-500/10 p-2 text-xs text-amber-700 dark:text-amber-200">
            {t("duplicateName", { name: selected.id })}
          </p>
        )}
        {selected.fields.map((field) => (
          <div key={field.key} className="space-y-1">
            <Label className="text-xs">{field.label}</Label>
            <Input
              type={field.secret ? "password" : "text"}
              placeholder={field.placeholder}
              value={values[field.key] ?? ""}
              onChange={(e) => setValues((v) => ({ ...v, [field.key]: e.target.value }))}
              className="text-xs"
            />
            {field.description && (
              <p className="text-[10px] text-muted-foreground">{field.description}</p>
            )}
          </div>
        ))}
        {selected.docsUrl && (
          <a
            href={selected.docsUrl}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground hover:underline"
          >
            <ExternalLinkIcon className="size-3" />
            {t("docs")}
          </a>
        )}
        <div className="flex justify-between gap-2 pt-2">
          <Button variant="ghost" size="sm" onClick={() => setSelected(null)}>
            {t("back")}
          </Button>
          <Button
            size="sm"
            onClick={handleSubmit}
            disabled={
              nameTaken ||
              selected.fields.some((f) => f.required !== false && !values[f.key]?.trim())
            }
          >
            {t(selected.managedService ? "addCopy" : "addServer")}
          </Button>
        </div>
      </div>
    )
  }

  return (
    <div className="space-y-3" data-testid="mcp-preset-grid">
      {onOpenWorkspaceImport && (
        <div
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-blue-500/25 bg-blue-500/5 px-3 py-2.5"
          data-testid="mcp-workspace-import-banner"
        >
          <div className="flex min-w-0 items-center gap-2.5">
            <FolderOpenIcon className="size-4 shrink-0 text-blue-600 dark:text-blue-400" />
            <div className="min-w-0">
              {workspaceProbe ? (
                <>
                  <p className="truncate text-xs font-medium text-blue-700 dark:text-blue-300">
                    {t("workspaceDetectedTitle", { cwd: workspaceProbe.cwd })}
                  </p>
                  <p className="truncate text-[11px] text-muted-foreground">
                    {t("workspaceDetectedSubtitle", {
                      count: workspaceProbe.unimportedNames.length,
                      names: workspaceProbe.unimportedNames.slice(0, 4).join(", "),
                    })}
                  </p>
                </>
              ) : (
                <>
                  <p className="text-xs font-medium">{t("workspaceImportTitle")}</p>
                  <p className="text-[11px] text-muted-foreground">
                    {t("workspaceImportSubtitle")}
                  </p>
                </>
              )}
            </div>
          </div>
          <Button
            type="button"
            size="sm"
            variant={workspaceProbe ? "default" : "outline"}
            className="h-7 shrink-0 text-xs"
            onClick={() => onOpenWorkspaceImport(workspaceProbe?.cwd)}
          >
            {workspaceProbe
              ? t("workspaceDetectedAction", { count: workspaceProbe.unimportedNames.length })
              : t("workspaceImportAction")}
          </Button>
        </div>
      )}

      <div className="relative">
        <SearchIcon className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
        <Input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape" && query) {
              event.preventDefault()
              setQuery("")
            }
          }}
          placeholder={t("search")}
          className={cn("h-8 pl-8 text-xs", query && "pr-7")}
        />
        {query && (
          <button
            type="button"
            onClick={() => setQuery("")}
            aria-label={tList("clearSearch")}
            className="absolute right-1.5 top-1/2 inline-flex size-5 -translate-y-1/2 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <XIcon className="size-3" />
          </button>
        )}
      </div>
      {allTags.length > 0 && (
        <div className="flex flex-wrap items-center gap-1">
          <TagChip
            active={activeTag == null}
            onClick={() => setActiveTag(null)}
            label={t("tagAll")}
          />
          {allTags.map((tag) => (
            <TagChip
              key={tag}
              active={activeTag === tag}
              onClick={() => setActiveTag((prev) => (prev === tag ? null : tag))}
              label={tag}
            />
          ))}
        </div>
      )}
      {activeTag && query.trim().length >= REGISTRY_MIN_QUERY && (
        <p className="text-[11px] text-muted-foreground" data-testid="mcp-registry-tag-hint">
          {t("registryTagHint")}{" "}
          <Button
            type="button"
            variant="link"
            size="sm"
            className="h-auto p-0 text-[11px]"
            onClick={() => setActiveTag(null)}
          >
            {t("clearTag")}
          </Button>
        </p>
      )}
      {presets.length === 0 && !registry.active ? (
        <p className="rounded-md border border-dashed p-6 text-center text-xs text-muted-foreground">
          {t("noMatch")}
        </p>
      ) : (
        presets.length > 0 && (
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 xl:grid-cols-3">
            {presets.map((p) => (
              <PresetCard
                key={p.id}
                preset={p}
                taken={existingNames.includes(p.id.toLowerCase()) && p.id !== "custom"}
                source="preset"
                takenLabel={t("addedBadge")}
                manageLabel={t("manageExisting")}
                oauthLabel={t("oauthBadge")}
                noAuthLabel={t("noAuthBadge")}
                registryLabel={t("registryBadge")}
                onPick={handlePick}
                onManage={onManageExisting ? () => onManageExisting(p.id) : undefined}
              />
            ))}
          </div>
        )
      )}

      {registry.active && (
        <div className="space-y-2 pt-1" data-testid="mcp-registry-results">
          <div className="flex items-center gap-1.5 pt-1">
            <span className="text-[10px] uppercase tracking-wider text-muted-foreground">
              {t("registryTitle")}
            </span>
            {registry.loading && (
              <Loader2Icon className="size-3 animate-spin text-muted-foreground" />
            )}
          </div>
          {registry.failed ? (
            <p className="rounded-md border border-dashed p-3 text-center text-[11px] text-muted-foreground">
              {t("registryError")}
            </p>
          ) : registry.presets.length === 0 && !registry.loading ? (
            <p className="rounded-md border border-dashed p-3 text-center text-[11px] text-muted-foreground">
              {t("registryEmpty")}
            </p>
          ) : (
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 xl:grid-cols-3">
              {registry.presets.map((p) => (
                <PresetCard
                  key={p.id}
                  preset={p}
                  taken={existingNames.includes(p.id.toLowerCase())}
                  source="registry"
                  takenLabel={t("addedBadge")}
                  manageLabel={t("manageExisting")}
                  oauthLabel={t("oauthBadge")}
                  noAuthLabel={t("noAuthBadge")}
                  registryLabel={t("registryBadge")}
                  onPick={handlePick}
                  onManage={onManageExisting ? () => onManageExisting(p.id) : undefined}
                />
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function PresetCard({
  preset,
  taken,
  source,
  takenLabel,
  manageLabel,
  oauthLabel,
  noAuthLabel,
  registryLabel,
  onPick,
  onManage,
}: {
  preset: McpPreset
  taken: boolean
  source: "preset" | "registry"
  takenLabel: string
  manageLabel: string
  oauthLabel: string
  noAuthLabel: string
  registryLabel: string
  onPick: (preset: McpPreset) => void
  onManage?: () => void
}) {
  const t = useTranslations("mcp.gallery")
  const managed = preset.managedService
  const isNoAuth =
    preset.id !== "custom" &&
    preset.auth !== "oauth" &&
    preset.fields.every((f) => !f.secret && f.required === false)

  if (managed || (taken && onManage)) {
    return (
      <div
        className="flex h-full flex-col justify-between gap-2 rounded-lg border bg-card p-3 text-left"
        data-testid={`mcp-preset-${managed ? "managed" : "added"}-${preset.id}`}
      >
        <div className="w-full space-y-1">
          <div className="flex w-full items-center gap-2">
            <span className="grid size-6 shrink-0 place-items-center rounded-md bg-muted text-muted-foreground">
              <TransportBadgeIcon transport={preset.transport} />
            </span>
            <span className="flex-1 truncate text-xs font-semibold">{preset.name}</span>
            <Badge variant="secondary" className="h-4 px-1.5 text-[9.5px] font-medium">
              {managed ? t("managedBadge") : takenLabel}
            </Badge>
          </div>
          <p className="line-clamp-2 text-[11px] text-muted-foreground">{preset.description}</p>
        </div>
        <div className="flex w-full items-center justify-between gap-1.5 pt-0.5">
          <div className="flex items-center gap-1">
            <span className="rounded bg-muted px-1.5 py-px font-mono text-[9.5px] uppercase text-muted-foreground">
              {preset.transport}
            </span>
            {source === "registry" && (
              <span className="rounded bg-blue-500/10 px-1.5 py-px text-[9.5px] font-medium text-blue-700 dark:text-blue-300">
                {registryLabel}
              </span>
            )}
          </div>
          <div className="flex flex-wrap items-center justify-end gap-1">
            {taken && onManage ? (
              <Button
                type="button"
                variant={managed ? "ghost" : "outline"}
                size="sm"
                className="h-6 px-2 text-[11px]"
                onClick={onManage}
              >
                {managed ? t("manageCopy") : manageLabel}
              </Button>
            ) : managed && !managed.vendorPending && !taken ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-6 px-2 text-[11px]"
                onClick={() => onPick(preset)}
              >
                {t("addCopy")}
              </Button>
            ) : null}
            {managed && (
              <Button asChild variant="outline" size="sm" className="h-6 px-2 text-[11px]">
                <Link href={externalServicesHref(managed.serviceId)}>{t("openService")}</Link>
              </Button>
            )}
          </div>
        </div>
      </div>
    )
  }

  return (
    <Button
      type="button"
      variant="outline"
      className="group h-full min-h-fit flex-col items-start justify-between gap-2 whitespace-normal rounded-lg bg-card p-3 text-left text-sm font-normal hover:border-primary/40 hover:bg-accent disabled:opacity-55"
      onClick={() => onPick(preset)}
      disabled={taken}
    >
      <div className="w-full space-y-1">
        <div className="flex w-full items-center gap-2">
          <span className="grid size-6 shrink-0 place-items-center rounded-md bg-muted text-muted-foreground">
            <TransportBadgeIcon transport={preset.transport} />
          </span>
          <span className="flex-1 truncate text-xs font-semibold">{preset.name}</span>
          {taken ? (
            <Badge variant="secondary" className="h-4 px-1.5 text-[9.5px] font-medium">
              {takenLabel}
            </Badge>
          ) : source === "registry" ? (
            <span className="rounded bg-blue-500/10 px-1.5 py-px text-[9.5px] font-medium text-blue-700 dark:text-blue-300">
              {registryLabel}
            </span>
          ) : isNoAuth ? (
            <span className="rounded bg-emerald-500/10 px-1.5 py-px text-[9.5px] font-medium text-emerald-700 dark:text-emerald-300">
              {noAuthLabel}
            </span>
          ) : null}
        </div>
        <p className="line-clamp-2 text-[11px] text-muted-foreground">{preset.description}</p>
      </div>
      <div className="flex w-full items-center gap-1.5 pt-0.5">
        <span className="rounded bg-muted px-1.5 py-px font-mono text-[9.5px] uppercase text-muted-foreground">
          {preset.transport}
        </span>
        {preset.auth === "oauth" && (
          <span className="rounded bg-blue-500/10 px-1.5 py-px text-[9.5px] font-medium text-blue-700 dark:text-blue-300">
            {oauthLabel}
          </span>
        )}
      </div>
    </Button>
  )
}

function TagChip({
  active,
  onClick,
  label,
}: {
  active: boolean
  onClick: () => void
  label: string
}) {
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        "h-5 rounded-pill px-2 text-[10px] font-normal uppercase tracking-wider",
        active
          ? "border-primary/40 bg-primary text-primary-foreground"
          : "border-border text-muted-foreground hover:border-primary/40 hover:bg-accent"
      )}
    >
      {label}
    </Button>
  )
}
