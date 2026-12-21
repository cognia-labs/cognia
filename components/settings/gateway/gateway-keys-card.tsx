"use client"

/**
 * Gateway API keys manager (desktop only).
 *
 * Issues, scopes, edits, toggles, copies, exports, and deletes keyring-backed
 * API keys the inbound gateway authenticates against. Includes quick scenario
 * preset templates, a key health summary strip, and status/name filtering.
 */

import { writeTextToClipboardOrThrow } from "@/hooks/ui/use-copy"
import { useCallback, useDeferredValue, useEffect, useMemo, useState } from "react"
import { useFormatter, useNow, useTranslations } from "next-intl"
import { useLiveQuery } from "dexie-react-hooks"
import {
  AlertTriangleIcon,
  CopyIcon,
  FilterXIcon,
  KeyRoundIcon,
  LockIcon,
  PencilIcon,
  PlusIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  SparklesIcon,
  TerminalSquareIcon,
  Trash2Icon,
} from "lucide-react"
import { toast } from "sonner"

import { Snippet, SnippetCopyButton, SnippetInput } from "@/components/ai-elements/snippet"
import { MotionCollapse, MotionReveal } from "@/components/chat/motion/motion-reveal"
import { SettingsEmptyState } from "@/components/settings/common/settings-section"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Item, ItemActions, ItemContent, ItemGroup, ItemTitle } from "@/components/ui/item"
import { Progress } from "@/components/ui/progress"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { Switch } from "@/components/ui/switch"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { useSecretReveal } from "@/hooks/use-secret-reveal"
import { listGatewayRequestLog, summarizePerKeyUsage } from "@/lib/db/gateway-request-log"
import { shellQuote } from "@/lib/mcp/config-transfer"
import {
  gatewayCreateKey,
  gatewayDeleteKey,
  gatewayListKeys,
  gatewayResetKeyQuota,
  gatewayRevealKey,
  gatewayUpdateKey,
} from "@/lib/tauri/gateway"
import { cn } from "@/lib/utils"
import {
  GATEWAY_RUN_API_SCOPES,
  type GatewayApiKey,
  type GatewayApiKeyRedacted,
  type GatewayRunApiScope,
} from "@/types/gateway"

import { GatewayPanelSection, GatewayPanelStack } from "./shared/panel-section"
import { SinceTime } from "./shared/since-time"

/** How many of the newest log rows the per-key usage line is computed over. */
export const KEY_USAGE_WINDOW = 500

/** Quota share at which the usage bar turns to a warning. */
const QUOTA_WARN_RATIO = 0.8

type KeyStatusFilter = "all" | "active" | "alerts"
type KeyPresetId = "claude" | "ci" | "agent" | "full"

function parseCsv(value: string): string[] {
  return value
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean)
}

function parsePositiveInt(value: string): number | null {
  const trimmed = value.trim()
  if (!trimmed) return null
  const n = Number.parseInt(trimmed, 10)
  return Number.isFinite(n) && n > 0 ? n : null
}

function parseExpiry(value: string): number | null {
  return value ? new Date(`${value}T23:59:59`).getTime() : null
}

function toDateInput(ms: number | null): string {
  if (ms == null) return ""
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, "0")
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

interface KeyDraft {
  name: string
  models: string
  expiry: string
  rate: string
  quota: string
  scopes: GatewayRunApiScope[]
}

const EMPTY_DRAFT: KeyDraft = {
  name: "",
  models: "",
  expiry: "",
  rate: "",
  quota: "",
  scopes: [],
}

const KEY_PRESETS: Record<KeyPresetId, Omit<KeyDraft, "name"> & { nameKey: string }> = {
  claude: {
    nameKey: "keyPresetClaude",
    models: "",
    expiry: "",
    rate: "120",
    quota: "2000000",
    scopes: [],
  },
  ci: {
    nameKey: "keyPresetCi",
    models: "fast",
    expiry: "",
    rate: "30",
    quota: "500000",
    scopes: [],
  },
  agent: {
    nameKey: "keyPresetAgent",
    models: "",
    expiry: "",
    rate: "60",
    quota: "1000000",
    scopes: ["runs:create", "runs:read", "runs:cancel", "artifacts:read"],
  },
  full: {
    nameKey: "keyPresetFull",
    models: "",
    expiry: "",
    rate: "",
    quota: "",
    scopes: [...GATEWAY_RUN_API_SCOPES],
  },
}

export function GatewayKeysCard({
  onChanged,
  onViewLogs,
  legacyKeyCount = 0,
  accountLocked = false,
}: {
  onChanged?: () => void
  onViewLogs?: (keyId: string) => void
  legacyKeyCount?: number
  accountLocked?: boolean
}) {
  const t = useTranslations("settings.gateway")
  const revealSecret = useSecretReveal()
  const format = useFormatter()
  const now = useNow({ updateInterval: 60_000 })
  const [keys, setKeys] = useState<GatewayApiKeyRedacted[]>([])
  const [loaded, setLoaded] = useState(false)
  const [listError, setListError] = useState<string | null>(null)
  const [retrying, setRetrying] = useState(false)
  const [freshKey, setFreshKey] = useState<GatewayApiKey | null>(null)
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
  const [editId, setEditId] = useState<string | null>(null)
  const [editDraft, setEditDraft] = useState<KeyDraft | null>(null)
  const [editNameError, setEditNameError] = useState(false)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [createOpen, setCreateOpen] = useState(false)
  const [activePreset, setActivePreset] = useState<KeyPresetId | null>(null)
  const [draft, setDraft] = useState<KeyDraft>(EMPTY_DRAFT)
  const [nameError, setNameError] = useState(false)
  const [creating, setCreating] = useState(false)
  const [statusFilter, setStatusFilter] = useState<KeyStatusFilter>("all")
  const [searchQuery, setSearchQuery] = useState("")
  const deferredSearchQuery = useDeferredValue(searchQuery)

  const recentRows = useLiveQuery(() => listGatewayRequestLog({ limit: KEY_USAGE_WINDOW }), [])
  const usageByKey = useMemo(() => summarizePerKeyUsage(recentRows ?? []), [recentRows])

  const refresh = useCallback(
    () =>
      gatewayListKeys()
        .then((next) => {
          setKeys(next)
          setListError(null)
        })
        .catch((e: unknown) => setListError(errMsg(e)))
        .finally(() => setLoaded(true)),
    []
  )

  useEffect(() => {
    void refresh()
  }, [refresh])

  const onRetryList = () => {
    setRetrying(true)
    void refresh().finally(() => setRetrying(false))
  }

  const createForced = loaded && listError === null && keys.length === 0 && !accountLocked
  const showCreate = !accountLocked && (createOpen || createForced)

  const nowMs = now.getTime()
  const { enabledCount, alertCount, displayedKeys } = useMemo(() => {
    let enabled = 0
    let alerts = 0
    const needle = deferredSearchQuery.trim().toLowerCase()
    const filtered: GatewayApiKeyRedacted[] = []
    for (const k of keys) {
      const expired = k.expiresAtMs != null && k.expiresAtMs <= nowMs
      const overQuota = k.quotaTokens != null && k.quotaUsedTokens >= k.quotaTokens
      const nearQuota =
        k.quotaTokens != null &&
        k.quotaTokens > 0 &&
        k.quotaUsedTokens / k.quotaTokens >= QUOTA_WARN_RATIO
      const hasAlert = !k.enabled || expired || overQuota || nearQuota
      const isActive = k.enabled && !expired && !overQuota
      if (isActive) enabled += 1
      if (hasAlert) alerts += 1

      if (statusFilter === "active" && !isActive) continue
      if (statusFilter === "alerts" && !hasAlert) continue
      if (
        needle &&
        !k.name.toLowerCase().includes(needle) &&
        !k.modelAllowlist.join(" ").toLowerCase().includes(needle)
      ) {
        continue
      }
      filtered.push(k)
    }
    return { enabledCount: enabled, alertCount: alerts, displayedKeys: filtered }
  }, [keys, nowMs, deferredSearchQuery, statusFilter])

  const filtersActive = statusFilter !== "all" || searchQuery.trim() !== ""
  const clearFilters = () => {
    setStatusFilter("all")
    setSearchQuery("")
  }

  const closeCreate = () => {
    setCreateOpen(false)
    setActivePreset(null)
    setNameError(false)
  }

  const mutate = async (id: string, run: () => Promise<void>) => {
    setBusyId(id)
    try {
      await run()
      await refresh()
      onChanged?.()
      return true
    } catch (e) {
      toast.error(errMsg(e))
      return false
    } finally {
      setBusyId(null)
    }
  }

  const onCreate = async () => {
    if (!draft.name.trim()) {
      setNameError(true)
      return
    }
    setCreating(true)
    try {
      const created = await gatewayCreateKey({
        name: draft.name.trim(),
        modelAllowlist: parseCsv(draft.models),
        expiresAtMs: parseExpiry(draft.expiry),
        rateLimitPerMin: parsePositiveInt(draft.rate),
        quotaTokens: parsePositiveInt(draft.quota),
      })
      setFreshKey(created)
      if (draft.scopes.length > 0) {
        try {
          await gatewayUpdateKey(created.id, { scopes: draft.scopes })
        } catch (e) {
          toast.error(t("createScopesFailed", { error: errMsg(e) }))
        }
      }
      setDraft(EMPTY_DRAFT)
      closeCreate()
      await refresh()
      onChanged?.()
    } catch (e) {
      toast.error(errMsg(e))
    } finally {
      setCreating(false)
    }
  }

  const startEdit = (k: GatewayApiKeyRedacted) => {
    setConfirmDeleteId(null)
    setEditNameError(false)
    closeCreate()
    setEditId(k.id)
    setEditDraft({
      name: k.name,
      models: k.modelAllowlist.join(", "),
      scopes: [...k.scopes],
      expiry: toDateInput(k.expiresAtMs),
      rate: k.rateLimitPerMin != null ? String(k.rateLimitPerMin) : "",
      quota: k.quotaTokens != null ? String(k.quotaTokens) : "",
    })
  }

  const closeEdit = () => {
    setEditId(null)
    setEditDraft(null)
    setEditNameError(false)
  }

  const focusCreateName = () => {
    requestAnimationFrame(() => {
      document.getElementById("gw-key-name")?.focus()
    })
  }

  const openCreate = () => {
    closeEdit()
    setConfirmDeleteId(null)
    setCreateOpen(true)
    focusCreateName()
  }

  const applyPreset = (presetId: KeyPresetId) => {
    closeEdit()
    setConfirmDeleteId(null)
    setActivePreset(presetId)
    const preset = KEY_PRESETS[presetId]
    setDraft({
      name: t(preset.nameKey),
      models: preset.models,
      expiry: preset.expiry,
      rate: preset.rate,
      quota: preset.quota,
      scopes: [...preset.scopes],
    })
    setNameError(false)
    setCreateOpen(true)
    focusCreateName()
  }

  const onSaveEdit = async (id: string) => {
    if (!editDraft) return
    if (!editDraft.name.trim()) {
      setEditNameError(true)
      return
    }
    const saved = await mutate(id, () =>
      gatewayUpdateKey(id, {
        name: editDraft.name.trim(),
        modelAllowlist: parseCsv(editDraft.models),
        scopes: editDraft.scopes,
        expiresAtMs: parseExpiry(editDraft.expiry),
        rateLimitPerMin: parsePositiveInt(editDraft.rate),
        quotaTokens: parsePositiveInt(editDraft.quota),
      })
    )
    if (saved) {
      closeEdit()
      toast.success(t("saved"))
    }
  }

  const onResetQuota = async (id: string) => {
    if (await mutate(id, () => gatewayResetKeyQuota(id))) toast.success(t("quotaReset"))
  }

  const onDelete = async (id: string) => {
    if (await mutate(id, () => gatewayDeleteKey(id))) setConfirmDeleteId(null)
  }

  const onCopySecret = async (id: string, asExport = false) => {
    try {
      await revealSecret(async () => {
        const secret = await gatewayRevealKey(id)
        if (!secret) {
          toast.error(t("copyFailed"))
          return
        }
        const payload = asExport ? `export COGNIA_GATEWAY_KEY=${shellQuote(secret)}` : secret
        await writeTextToClipboardOrThrow(payload)
        toast.success(t("keyCopied"))
      })
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t("copyFailed"))
    }
  }

  return (
    <GatewayPanelStack>
      {accountLocked ? (
        <Alert data-testid="gateway-keys-locked">
          <LockIcon />
          <AlertDescription>{t("accountLocked")}</AlertDescription>
        </Alert>
      ) : null}

      {legacyKeyCount > 0 && (
        <Alert>
          <KeyRoundIcon />
          <AlertTitle>{t("legacyKeysHeading")}</AlertTitle>
          <AlertDescription>{t("legacyKeysHelp", { count: legacyKeyCount })}</AlertDescription>
        </Alert>
      )}

      <GatewayPanelSection
        icon={<KeyRoundIcon className="size-4" />}
        title={t("keysHeading")}
        description={t("keysHelp")}
        badge={keys.length > 0 ? String(keys.length) : undefined}
        action={
          createForced || accountLocked ? null : (
            <Button
              type="button"
              size="sm"
              variant={showCreate ? "secondary" : "default"}
              onClick={() => (showCreate ? closeCreate() : openCreate())}
              aria-expanded={showCreate}
              aria-controls="gw-key-create"
              data-testid="gateway-key-new"
            >
              <PlusIcon className="size-3.5" aria-hidden />
              {t("newKey")}
            </Button>
          )
        }
      >
        {keys.length > 0 ? (
          <div
            className="flex flex-wrap items-center gap-2 rounded-lg bg-muted/50 px-3 py-2 text-xs"
            data-testid="gateway-keys-health"
          >
            <Badge variant="outline">{t("keysHealthTotal", { count: keys.length })}</Badge>
            <Badge variant="success">{t("keysHealthEnabled", { count: enabledCount })}</Badge>
            {alertCount > 0 ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                className="h-5 rounded-full bg-warning px-2 text-[11px] text-warning-foreground hover:bg-warning/90"
                onClick={() => setStatusFilter((cur) => (cur === "alerts" ? "all" : "alerts"))}
              >
                {t("keysHealthAlerts", { count: alertCount })}
              </Button>
            ) : null}
          </div>
        ) : null}

        {!accountLocked ? (
          <div className="flex flex-wrap items-center gap-1.5" data-testid="gateway-key-presets">
            <span className="text-xs text-muted-foreground">{t("keyPresetsLabel")}:</span>
            {(
              [
                ["claude", "keyPresetClaude"],
                ["ci", "keyPresetCi"],
                ["agent", "keyPresetAgent"],
                ["full", "keyPresetFull"],
              ] as const
            ).map(([id, labelKey]) => (
              <Button
                key={id}
                type="button"
                size="xs"
                variant={activePreset === id && showCreate ? "default" : "outline"}
                className="rounded-full"
                onClick={() => applyPreset(id)}
                data-testid={`gateway-key-preset-${id}`}
              >
                {id === "claude" ? <SparklesIcon className="size-3" aria-hidden /> : null}
                {t(labelKey)}
              </Button>
            ))}
          </div>
        ) : null}

        <MotionCollapse open={freshKey !== null}>
          {freshKey ? (
            <Alert data-testid="gateway-fresh-key">
              <KeyRoundIcon />
              <AlertTitle>{t("newKeyHeading")}</AlertTitle>
              <AlertDescription className="w-full gap-2">
                <div className="flex w-full min-w-0 flex-col gap-2 @md/gateway-pane:flex-row">
                  <Snippet code={freshKey.secret} className="min-w-0 flex-1">
                    <SnippetInput aria-label={t("newKeyHeading")} className="text-xs" />
                    <SnippetCopyButton
                      aria-label={t("copyKey")}
                      title={t("copyKey")}
                      onCopy={() => toast.success(t("keyCopied"))}
                      onError={(error) =>
                        toast.error(error instanceof Error ? error.message : t("copyFailed"))
                      }
                    />
                  </Snippet>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="self-end @md/gateway-pane:self-auto"
                    onClick={() => setFreshKey(null)}
                  >
                    {t("hide")}
                  </Button>
                </div>
                <p>{t("newKeyReveal")}</p>
              </AlertDescription>
            </Alert>
          ) : null}
        </MotionCollapse>

        <MotionCollapse open={showCreate}>
          {showCreate ? (
            <form
              id="gw-key-create"
              aria-labelledby="gw-key-create-title"
              className="flex flex-col gap-3 rounded-lg border border-transparent bg-muted/50 p-3 @lg/gateway-pane:p-4"
              data-testid="gateway-key-create-form"
              noValidate
              onSubmit={(e) => {
                e.preventDefault()
                void onCreate()
              }}
              onKeyDown={(e) => {
                if (e.key === "Escape" && !createForced) {
                  e.preventDefault()
                  closeCreate()
                }
              }}
            >
              <div className="space-y-0.5">
                <h4 id="gw-key-create-title" className="text-sm font-medium">
                  {t("createKey")}
                </h4>
                <p className="text-xs text-muted-foreground">{t("createKeyHelp")}</p>
              </div>
              <FieldGroup className="grid grid-cols-1 gap-3 @lg/gateway-pane:grid-cols-2">
                <KeyFormFields
                  idPrefix="gw-key"
                  draft={draft}
                  nameError={nameError}
                  placeholders
                  onChange={(patch) => {
                    setDraft((current) => ({ ...current, ...patch }))
                    if (patch.name !== undefined) setNameError(false)
                  }}
                />
                <KeyScopeFields
                  idPrefix="gw-key-scope"
                  scopes={draft.scopes}
                  testId="gateway-key-create-scopes"
                  onChange={(scopes) => setDraft((current) => ({ ...current, scopes }))}
                />
              </FieldGroup>
              <div className="flex flex-wrap items-center gap-2">
                <Button type="submit" size="sm" disabled={creating}>
                  {creating ? (
                    <Spinner className="size-4" aria-hidden />
                  ) : (
                    <PlusIcon className="size-4" aria-hidden />
                  )}
                  {t("createKey")}
                </Button>
                {createForced ? null : (
                  <Button type="button" size="sm" variant="ghost" onClick={closeCreate}>
                    {t("cancel")}
                  </Button>
                )}
              </div>
            </form>
          ) : null}
        </MotionCollapse>

        {keys.length > 0 ? (
          <div className="flex flex-wrap items-center gap-2">
            <ToggleGroup
              type="single"
              variant="outline"
              size="sm"
              value={statusFilter}
              onValueChange={(value) => {
                if (value) setStatusFilter(value as KeyStatusFilter)
              }}
              aria-label={t("keysHeading")}
            >
              <ToggleGroupItem value="all">{t("keyFilterAll")}</ToggleGroupItem>
              <ToggleGroupItem value="active">{t("keyFilterActive")}</ToggleGroupItem>
              <ToggleGroupItem value="alerts">{t("keyFilterAlerts")}</ToggleGroupItem>
            </ToggleGroup>
            <Input
              value={searchQuery}
              placeholder={t("keySearchPlaceholder")}
              aria-label={t("keySearchPlaceholder")}
              className="h-8 min-w-0 flex-1 basis-40 text-xs"
              onChange={(e) => setSearchQuery(e.target.value)}
              data-testid="gateway-keys-search"
            />
            {filtersActive ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-8"
                onClick={clearFilters}
                data-testid="gateway-keys-clear-filters"
              >
                <FilterXIcon className="size-3.5" aria-hidden />
                {t("keyClearFilters")}
              </Button>
            ) : null}
          </div>
        ) : null}

        {listError !== null ? (
          <Alert variant="destructive" data-testid="gateway-keys-error">
            <AlertTriangleIcon />
            <AlertTitle>{t("keysLoadFailed")}</AlertTitle>
            <AlertDescription className="flex w-full flex-col gap-2">
              <p className="break-words font-mono text-[11px]">{listError}</p>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="self-start"
                disabled={retrying}
                onClick={onRetryList}
                data-testid="gateway-keys-retry"
              >
                {retrying ? (
                  <Spinner className="size-3.5" aria-hidden />
                ) : (
                  <RefreshCwIcon className="size-3.5" aria-hidden />
                )}
                {t("configRetry")}
              </Button>
            </AlertDescription>
          </Alert>
        ) : null}

        {!loaded ? (
          <div
            className="flex flex-col gap-2"
            aria-busy="true"
            aria-label={t("keysLoading")}
            data-testid="gateway-keys-loading"
          >
            <Skeleton className="h-20" />
            <Skeleton className="h-20" />
          </div>
        ) : keys.length === 0 ? (
          accountLocked ? (
            <SettingsEmptyState
              icon={<KeyRoundIcon className="size-5" />}
              title={t("keysLockedEmpty")}
              className="py-6"
            />
          ) : listError === null ? (
            <p className="text-xs text-muted-foreground" data-testid="gateway-keys-empty">
              {t("keysEmpty")}
            </p>
          ) : null
        ) : displayedKeys.length === 0 ? (
          <SettingsEmptyState
            icon={<FilterXIcon className="size-5" />}
            title={t("keysEmptyFiltered")}
            className="py-6"
            action={
              <Button type="button" size="sm" variant="outline" onClick={clearFilters}>
                {t("keyClearFilters")}
              </Button>
            }
          />
        ) : (
          <ItemGroup className="gap-2" data-testid="gateway-keys">
            {displayedKeys.map((k, index) => {
              const expired = k.expiresAtMs != null && k.expiresAtMs <= nowMs
              const overQuota = k.quotaTokens != null && k.quotaUsedTokens >= k.quotaTokens
              const quotaRatio =
                k.quotaTokens != null && k.quotaTokens > 0
                  ? Math.min(k.quotaUsedTokens / k.quotaTokens, 1)
                  : null
              const usage = usageByKey.get(k.id)
              const usageText = t("keyRecentUsageValue", {
                requests: usage?.requests ?? 0,
                errors: usage?.errors ?? 0,
              })
              const isEditing = editId === k.id
              const busy = busyId === k.id
              return (
                <MotionReveal key={k.id} index={index}>
                  <Item
                    role="listitem"
                    variant="muted"
                    className={cn("items-start gap-3", !k.enabled && "opacity-75")}
                    aria-busy={busy || undefined}
                  >
                    <ItemContent className="min-w-0 basis-60 gap-2">
                      <ItemTitle className="w-full min-w-0 flex-wrap">
                        <span className="truncate">{k.name}</span>
                        <Badge
                          variant="outline"
                          className="max-w-full truncate font-mono text-[10px] font-normal"
                        >
                          {k.secretPreview}
                        </Badge>
                        {!k.enabled && <Badge variant="outline">{t("keyDisabled")}</Badge>}
                        {expired && <Badge variant="destructive">{t("keyExpired")}</Badge>}
                        {overQuota && <Badge variant="destructive">{t("quotaExceeded")}</Badge>}
                      </ItemTitle>
                      <dl
                        className="grid grid-cols-1 gap-x-4 gap-y-1 text-[11px] @md/gateway-pane:grid-cols-2 @2xl/gateway-pane:grid-cols-3"
                        data-testid={`gateway-key-meta-${k.id}`}
                      >
                        <KeyMeta label={t("keyModels")}>
                          {k.modelAllowlist.length === 0
                            ? t("keyModelsAll")
                            : k.modelAllowlist.join(", ")}
                        </KeyMeta>
                        <KeyMeta label={t("keyScopes")}>
                          {k.scopes.length === 0 ? t("keyScopesNone") : k.scopes.join(", ")}
                        </KeyMeta>
                        <KeyMeta label={t("keyRateLimit")}>
                          {k.rateLimitPerMin ?? t("keyRateLimitNone")}
                        </KeyMeta>
                        <KeyMeta label={t("keyExpiry")}>
                          {k.expiresAtMs
                            ? format.dateTime(new Date(k.expiresAtMs), { dateStyle: "medium" })
                            : t("keyNeverExpires")}
                        </KeyMeta>
                        <KeyMeta label={t("keyLastUsed")}>
                          {k.lastUsedAtMs ? (
                            <SinceTime date={new Date(k.lastUsedAtMs)} now={now} />
                          ) : (
                            t("keyNeverUsed")
                          )}
                        </KeyMeta>
                        <KeyMeta label={t("keyCreated")}>
                          {format.dateTime(new Date(k.createdAtMs), { dateStyle: "medium" })}
                        </KeyMeta>
                        <KeyMeta label={t("keyRecentUsage")}>
                          {onViewLogs ? (
                            <Button
                              type="button"
                              variant="link"
                              size="xs"
                              className="h-auto max-w-full justify-start p-0 text-[11px] font-normal text-foreground underline decoration-muted-foreground/60 decoration-dotted underline-offset-2 hover:decoration-solid"
                              onClick={() => onViewLogs(k.id)}
                              aria-label={t("keyViewLogsAria", { name: k.name, usage: usageText })}
                              title={t("keyViewLogs")}
                              data-testid={`gateway-key-usage-${k.id}`}
                            >
                              <span className="truncate">{usageText}</span>
                            </Button>
                          ) : (
                            <span data-testid={`gateway-key-usage-${k.id}`}>{usageText}</span>
                          )}
                        </KeyMeta>
                      </dl>
                      <div className="flex flex-col gap-1">
                        <p className="text-[11px] text-muted-foreground">
                          {t("keyQuota")}:{" "}
                          {k.quotaTokens != null
                            ? t("keyQuotaUsed", {
                                used: format.number(k.quotaUsedTokens),
                                total: format.number(k.quotaTokens),
                              })
                            : t("keyQuotaNone")}
                        </p>
                        {quotaRatio != null ? (
                          <Progress
                            value={Math.round(quotaRatio * 100)}
                            aria-label={t("keyQuota")}
                            className={cn(
                              "h-1.5",
                              quotaRatio >= 1
                                ? "[&_[data-slot=progress-indicator]]:bg-destructive"
                                : quotaRatio >= QUOTA_WARN_RATIO &&
                                    "[&_[data-slot=progress-indicator]]:bg-warning"
                            )}
                            data-testid={`gateway-key-quota-${k.id}`}
                          />
                        ) : null}
                      </div>
                    </ItemContent>
                    <ItemActions className="max-w-full flex-wrap justify-end">
                      <Switch
                        checked={k.enabled}
                        disabled={busy}
                        onCheckedChange={(enabled) =>
                          void mutate(k.id, () => gatewayUpdateKey(k.id, { enabled }))
                        }
                        aria-label={`${k.enabled ? t("disable") : t("enable")} ${k.name}`}
                      />
                      {k.quotaTokens != null && (
                        <Button
                          type="button"
                          size="icon-sm"
                          variant="ghost"
                          disabled={busy}
                          onClick={() => void onResetQuota(k.id)}
                          aria-label={`${t("resetQuota")} ${k.name}`}
                          title={t("resetQuota")}
                        >
                          <RotateCcwIcon className="size-3.5" aria-hidden />
                        </Button>
                      )}
                      <Button
                        type="button"
                        size="icon-sm"
                        variant={isEditing ? "secondary" : "ghost"}
                        disabled={busy}
                        onClick={() => (isEditing ? closeEdit() : startEdit(k))}
                        aria-label={`${t("editKey")} ${k.name}`}
                        aria-expanded={isEditing}
                        title={t("editKey")}
                      >
                        <PencilIcon className="size-3.5" aria-hidden />
                      </Button>
                      <Button
                        type="button"
                        size="icon-sm"
                        variant="ghost"
                        disabled={busy}
                        onClick={() => void onCopySecret(k.id, false)}
                        aria-label={`${t("copyKey")} ${k.name}`}
                        title={t("copyKey")}
                      >
                        <CopyIcon className="size-3.5" aria-hidden />
                      </Button>
                      <Button
                        type="button"
                        size="icon-sm"
                        variant="ghost"
                        disabled={busy}
                        onClick={() => void onCopySecret(k.id, true)}
                        aria-label={`${t("copyKeyExport")} ${k.name}`}
                        title={t("copyKeyExport")}
                      >
                        <TerminalSquareIcon className="size-3.5" aria-hidden />
                      </Button>
                      <Button
                        type="button"
                        size="icon-sm"
                        variant={confirmDeleteId === k.id ? "secondary" : "ghost"}
                        disabled={busy}
                        onClick={() => setConfirmDeleteId((cur) => (cur === k.id ? null : k.id))}
                        aria-label={`${t("deleteKey")} ${k.name}`}
                        aria-expanded={confirmDeleteId === k.id}
                        title={t("deleteKey")}
                      >
                        <Trash2Icon className="size-3.5" aria-hidden />
                      </Button>
                    </ItemActions>
                    <div className="w-full basis-full">
                      <MotionCollapse open={confirmDeleteId === k.id}>
                        {confirmDeleteId === k.id ? (
                          <Alert variant="destructive" className="mt-1">
                            <AlertDescription className="flex w-full flex-col gap-2 @md/gateway-pane:flex-row @md/gateway-pane:items-center">
                              <p className="flex-1">{t("deleteKeyConfirm")}</p>
                              <div className="flex flex-wrap gap-2">
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="destructive"
                                  disabled={busy}
                                  onClick={() => void onDelete(k.id)}
                                >
                                  {busy ? <Spinner className="size-3.5" aria-hidden /> : null}
                                  {t("deleteKey")}
                                </Button>
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="ghost"
                                  onClick={() => setConfirmDeleteId(null)}
                                >
                                  {t("cancel")}
                                </Button>
                              </div>
                            </AlertDescription>
                          </Alert>
                        ) : null}
                      </MotionCollapse>
                      <MotionCollapse open={isEditing && editDraft !== null}>
                        {isEditing && editDraft ? (
                          <form
                            noValidate
                            onSubmit={(e) => {
                              e.preventDefault()
                              void onSaveEdit(k.id)
                            }}
                            onKeyDown={(e) => {
                              if (e.key === "Escape") {
                                e.preventDefault()
                                closeEdit()
                              }
                            }}
                          >
                            <FieldGroup
                              className="mt-2 grid grid-cols-1 gap-3 border-t pt-3 @lg/gateway-pane:grid-cols-2"
                              data-testid={`gateway-key-edit-${k.id}`}
                            >
                              <KeyFormFields
                                idPrefix={`edit-${k.id}`}
                                draft={editDraft}
                                nameError={editNameError}
                                onChange={(patch) => {
                                  setEditDraft({ ...editDraft, ...patch })
                                  if (patch.name !== undefined) setEditNameError(false)
                                }}
                              />
                              <KeyScopeFields
                                idPrefix={`edit-scope-${k.id}`}
                                scopes={editDraft.scopes}
                                testId={`gateway-key-scopes-${k.id}`}
                                onChange={(scopes) => setEditDraft({ ...editDraft, scopes })}
                              />
                              <div className="flex flex-wrap items-center gap-2 @lg/gateway-pane:col-span-2">
                                <Button type="submit" size="sm" disabled={busy}>
                                  {busy ? <Spinner className="size-3.5" aria-hidden /> : null}
                                  {t("save")}
                                </Button>
                                <Button type="button" size="sm" variant="ghost" onClick={closeEdit}>
                                  {t("cancel")}
                                </Button>
                              </div>
                            </FieldGroup>
                          </form>
                        ) : null}
                      </MotionCollapse>
                    </div>
                  </Item>
                </MotionReveal>
              )
            })}
          </ItemGroup>
        )}
      </GatewayPanelSection>
    </GatewayPanelStack>
  )
}

function KeyMeta({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex min-w-0 gap-1.5">
      <dt className="shrink-0 text-muted-foreground">{label}</dt>
      <dd className="min-w-0 truncate">{children}</dd>
    </div>
  )
}

function KeyFormFields({
  idPrefix,
  draft,
  nameError,
  placeholders = false,
  onChange,
}: {
  idPrefix: string
  draft: KeyDraft
  nameError: boolean
  placeholders?: boolean
  onChange: (patch: Partial<KeyDraft>) => void
}) {
  const t = useTranslations("settings.gateway")
  const nameErrorId = `${idPrefix}-name-error`

  return (
    <>
      <Field data-invalid={nameError || undefined}>
        <FieldLabel htmlFor={`${idPrefix}-name`}>{t("keyName")}</FieldLabel>
        <Input
          id={`${idPrefix}-name`}
          value={draft.name}
          placeholder={placeholders ? t("keyNamePlaceholder") : undefined}
          aria-invalid={nameError}
          aria-describedby={nameError ? nameErrorId : undefined}
          onChange={(e) => onChange({ name: e.target.value })}
        />
        {nameError ? <FieldError id={nameErrorId}>{t("keyNameRequired")}</FieldError> : null}
      </Field>
      <Field>
        <FieldLabel htmlFor={`${idPrefix}-models`}>{t("keyModels")}</FieldLabel>
        <Input
          id={`${idPrefix}-models`}
          value={draft.models}
          placeholder={t("keyModelsPlaceholder")}
          onChange={(e) => onChange({ models: e.target.value })}
        />
        <FieldDescription>{t("keyModelsHelp")}</FieldDescription>
      </Field>
      <Field>
        <FieldLabel htmlFor={`${idPrefix}-expiry`}>{t("keyExpiry")}</FieldLabel>
        <Input
          id={`${idPrefix}-expiry`}
          type="date"
          value={draft.expiry}
          onChange={(e) => onChange({ expiry: e.target.value })}
        />
        <FieldDescription>{t("keyExpiryHelp")}</FieldDescription>
      </Field>
      <Field>
        <FieldLabel htmlFor={`${idPrefix}-rate`}>{t("keyRateLimit")}</FieldLabel>
        <Input
          id={`${idPrefix}-rate`}
          type="number"
          min={1}
          value={draft.rate}
          placeholder={t("keyRateLimitNone")}
          onChange={(e) => onChange({ rate: e.target.value })}
        />
        <FieldDescription>{t("keyRateLimitHelp")}</FieldDescription>
      </Field>
      <Field>
        <FieldLabel htmlFor={`${idPrefix}-quota`}>{t("keyQuota")}</FieldLabel>
        <Input
          id={`${idPrefix}-quota`}
          type="number"
          min={1}
          value={draft.quota}
          placeholder={t("keyQuotaNone")}
          onChange={(e) => onChange({ quota: e.target.value })}
        />
        <FieldDescription>{t("keyQuotaHelp")}</FieldDescription>
      </Field>
    </>
  )
}

function KeyScopeFields({
  idPrefix,
  scopes,
  testId,
  onChange,
}: {
  idPrefix: string
  scopes: readonly GatewayRunApiScope[]
  testId: string
  onChange: (scopes: GatewayRunApiScope[]) => void
}) {
  const t = useTranslations("settings.gateway")

  return (
    <Field className="@lg/gateway-pane:col-span-2">
      <FieldLabel>{t("keyScopes")}</FieldLabel>
      <div className="flex flex-wrap gap-x-4 gap-y-2" data-testid={testId}>
        {GATEWAY_RUN_API_SCOPES.map((scope) => (
          <label
            key={scope}
            className="flex items-center gap-2 text-xs"
            htmlFor={`${idPrefix}-${scope}`}
          >
            <Switch
              id={`${idPrefix}-${scope}`}
              checked={scopes.includes(scope)}
              onCheckedChange={(on) =>
                onChange(on ? [...scopes, scope] : scopes.filter((held) => held !== scope))
              }
              aria-label={scope}
            />
            <span className="font-mono">{scope}</span>
          </label>
        ))}
      </div>
      <FieldDescription>{t("keyScopesHelp")}</FieldDescription>
    </Field>
  )
}
