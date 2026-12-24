"use client"

/**
 * Guided setup & health wizard for Personal Assistant data sources (`F7`):
 *  - Lark Calendar & Tasks (`lark-cli` built-in capability probe)
 *  - Gmail, Google Calendar, and Outlook / Microsoft 365 (stdio MCP presets
 *    backed by OS keyring secret storage and ADR-0239 outbound governance)
 */

import { useCallback, useEffect, useRef, useState } from "react"
import Link from "next/link"
import { useLiveQuery } from "dexie-react-hooks"
import { useLocale, useTranslations } from "next-intl"
import {
  CheckCircle2Icon,
  ExternalLinkIcon,
  FileTextIcon,
  KeyRoundIcon,
  Loader2Icon,
  RefreshCwIcon,
  ShieldAlertIcon,
} from "lucide-react"
import { toast } from "sonner"

import { Surface } from "@/components/surface/surface"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import {
  probeAllPersonalDataSources,
  probePersonalDataSource,
  type PersonalDataSourceHealth,
  type PersonalDataSourceStatus,
} from "@/lib/integrations/personal-sources/health-probe"
import { lastSourceReads, type RadarSourceRead } from "@/lib/radar/source-reads"
import {
  PERSONAL_DATA_SOURCE_PRESETS,
  findPersonalSourceMcpServer,
  parseCommandArgsLine,
  setPersonalSourceEnabled,
  upsertPersonalSourceMcpServer,
  PersonalSourcePathError,
  validatePersonalSourcePathValue,
  type PersonalDataSourceId,
  type PersonalDataSourcePreset,
} from "@/lib/integrations/personal-sources/presets"
import { isMcpSecretRef } from "@/lib/mcp/credentials"
import { useActiveDatabaseEpoch } from "@/hooks/db/use-active-database-epoch"
import { captureDatabaseScope, getDb } from "@/lib/db/schema"
import { getSettings, saveSettings } from "@/lib/db/settings"
import {
  DEFAULT_RADAR_SETTINGS,
  type RadarExternalSourcesSettings,
} from "@cognia/plugin-contract/types/radar/index"

export interface PersonalSourcesTabProps {
  hostAvailable?: boolean
}

function statusBadgeVariant(
  status: PersonalDataSourceStatus
): "default" | "secondary" | "destructive" | "outline" {
  switch (status) {
    case "ready":
      return "secondary"
    case "reauth_required":
    case "unreachable":
    case "missing_tools":
      return "destructive"
    case "disabled":
    case "unconfigured":
    case "desktop_required":
      return "outline"
  }
}

interface McpDraftState {
  command: string
  argsLine: string
  configEnvValue: string
  secretValue: string
  hasSavedSecret: boolean
  argsModified: boolean
  enabled: boolean
}

/** Whether a report really got anything from the source, next to whether its tools were found. */
function SourceLastRead({ id, read }: { id: PersonalDataSourceId; read?: RadarSourceRead }) {
  const t = useTranslations("settings.connections.personalSources.lastRead")
  const tReason = useTranslations("radar.coverage.reasons")
  const locale = useLocale()
  const format = (at: number) =>
    new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(at)
  return (
    <div
      className="space-y-0.5 text-[11px] text-muted-foreground"
      data-testid={`personal-source-last-read-${id}`}
    >
      {read?.failure ? (
        <p className="text-destructive">
          {t("failed", {
            date: format(read.failure.at),
            reason: tReason(read.failure.reason),
          })}
        </p>
      ) : null}
      <p>{read?.readAt !== undefined ? t("read", { date: format(read.readAt) }) : t("never")}</p>
    </div>
  )
}

export function PersonalSourcesTab(props: PersonalSourcesTabProps) {
  // Key by active database epoch so switching Companion Hosts / accounts cleanly
  // drops unsaved drafts (including secrets), health probes, and save queues (#5d).
  const dbEpoch = useActiveDatabaseEpoch()
  return <PersonalSourcesTabContent key={dbEpoch} {...props} />
}

function PersonalSourcesTabContent({ hostAvailable = true }: PersonalSourcesTabProps) {
  const t = useTranslations("settings.connections.personalSources")
  const [healthMap, setHealthMap] = useState<
    Partial<Record<PersonalDataSourceId, PersonalDataSourceHealth>>
  >({})
  const [probingId, setProbingId] = useState<PersonalDataSourceId | "all" | null>(null)
  const [savingId, setSavingId] = useState<PersonalDataSourceId | null>(null)
  const [radarSources, setRadarSources] = useState<RadarExternalSourcesSettings>({})
  const reads = useLiveQuery(() => lastSourceReads(), [])
  const dirtyIdsRef = useRef<Set<Exclude<PersonalDataSourceId, "lark">>>(new Set())
  const radarSaveChainRef = useRef<Promise<void>>(Promise.resolve())
  const [drafts, setDrafts] = useState<
    Record<Exclude<PersonalDataSourceId, "lark">, McpDraftState>
  >(() => ({
    gmail: {
      command: "npx",
      argsLine: "-y @gongrzhe/server-gmail-autoauth-mcp",
      configEnvValue: "",
      secretValue: "",
      hasSavedSecret: false,
      argsModified: false,
      enabled: true,
    },
    "google-calendar": {
      command: "npx",
      argsLine: "-y @cocal/google-calendar-mcp",
      configEnvValue: "",
      secretValue: "",
      hasSavedSecret: false,
      argsModified: false,
      enabled: true,
    },
    outlook: {
      command: "npx",
      argsLine: "-y @softeria/ms-365-mcp-server",
      configEnvValue: "",
      secretValue: "",
      hasSavedSecret: false,
      argsModified: false,
      enabled: true,
    },
  }))

  const markDirty = (id: Exclude<PersonalDataSourceId, "lark">) => {
    dirtyIdsRef.current.add(id)
  }

  // Refresh health statuses only — never clobber unsaved form drafts (B6).
  const refreshAll = useCallback(async () => {
    setProbingId("all")
    try {
      const results = await probeAllPersonalDataSources({ hostAvailable })
      setHealthMap(results)
    } finally {
      setProbingId(null)
    }
  }, [hostAvailable])

  useEffect(() => {
    let cancelled = false
    const mcpIds: Array<Exclude<PersonalDataSourceId, "lark">> = [
      "gmail",
      "google-calendar",
      "outlook",
    ]
    // Decouple fast local Dexie/settings hydration from slow MCP/CLI probes (B6).
    void Promise.all([
      Promise.all(mcpIds.map((id) => findPersonalSourceMcpServer(id).catch(() => undefined))),
      getSettings().catch(() => undefined),
    ]).then(([existingServers, appSettings]) => {
      if (cancelled) return
      setRadarSources((prev) => ({
        ...(appSettings?.attentionRadar?.externalSources ?? {}),
        ...prev,
      }))
      setDrafts((prev) => {
        const next = { ...prev }
        mcpIds.forEach((id, idx) => {
          if (dirtyIdsRef.current.has(id)) return
          const row = existingServers[idx]
          if (!row) return
          const preset = PERSONAL_DATA_SOURCE_PRESETS.find((p) => p.id === id)
          const cfg = row.config as {
            command?: string
            args?: unknown[]
            env?: Record<string, unknown>
          }
          const argsStr = Array.isArray(cfg.args)
            ? cfg.args.filter((a): a is string => typeof a === "string").join(" ")
            : prev[id].argsLine
          const savedPath =
            preset?.configEnvKey && typeof cfg.env?.[preset.configEnvKey] === "string"
              ? (cfg.env[preset.configEnvKey] as string)
              : ""
          const hasSavedSecret = Boolean(
            preset?.secretEnvKey && isMcpSecretRef(cfg.env?.[preset.secretEnvKey])
          )
          next[id] = {
            command:
              typeof cfg.command === "string" && cfg.command ? cfg.command : prev[id].command,
            argsLine: argsStr,
            configEnvValue: savedPath,
            secretValue: "",
            hasSavedSecret,
            argsModified: false,
            enabled: row.enabled,
          }
        })
        return next
      })
    })
    void probeAllPersonalDataSources({ hostAvailable }).then((results) => {
      if (!cancelled) setHealthMap(results)
    })
    return () => {
      cancelled = true
    }
  }, [hostAvailable])

  const handleProbeOne = async (id: PersonalDataSourceId) => {
    setProbingId(id)
    try {
      const res = await probePersonalDataSource(id, { hostAvailable })
      setHealthMap((prev) => ({ ...prev, [id]: res }))
    } finally {
      setProbingId(null)
    }
  }

  const handleSaveMcpSource = async (
    preset: PersonalDataSourcePreset,
    options: { clearSecret?: boolean } = {}
  ) => {
    if (preset.id === "lark") return
    const id = preset.id
    const draft = drafts[id]
    const scope = captureDatabaseScope()
    setSavingId(id)
    try {
      if (preset.configEnvKey) {
        validatePersonalSourcePathValue(draft.configEnvValue)
      }
      if (!scope.isActive()) return
      const saved = await upsertPersonalSourceMcpServer({
        sourceId: id,
        displayName: t(`sources.${id}.title`),
        command: draft.command,
        ...(draft.argsModified || !healthMap[id]?.serverId
          ? { args: parseCommandArgsLine(draft.argsLine) }
          : {}),
        ...(preset.configEnvKey ? { configEnvValue: draft.configEnvValue } : {}),
        ...(preset.secretEnvKey && !options.clearSecret ? { secretValue: draft.secretValue } : {}),
        ...(options.clearSecret ? { clearSecret: true } : {}),
        enabled: draft.enabled,
      })
      if (!scope.isActive()) return
      dirtyIdsRef.current.delete(id)
      const savedEnv = (saved.config as { env?: Record<string, unknown> } | undefined)?.env
      const hasSavedSecret = Boolean(
        preset.secretEnvKey && isMcpSecretRef(savedEnv?.[preset.secretEnvKey])
      )
      setDrafts((prev) => ({
        ...prev,
        [id]: { ...prev[id], secretValue: "", hasSavedSecret, argsModified: false },
      }))
      const probed = await probePersonalDataSource(id, { hostAvailable })
      if (!scope.isActive()) return
      setHealthMap((prev) => ({ ...prev, [id]: probed }))
      toast.success(t("toasts.saved", { name: t(`sources.${id}.title`) }))
    } catch (err) {
      if (!scope.isActive()) return
      if (err instanceof PersonalSourcePathError) {
        const key =
          err.code === "multiline"
            ? "toasts.invalidPathMultiline"
            : err.code === "pii"
              ? "toasts.invalidPathPii"
              : "toasts.invalidPathSecret"
        toast.error(t(key))
      } else {
        toast.error(t("toasts.saveFailed"))
      }
    } finally {
      if (scope.isActive()) setSavingId(null)
    }
  }

  const handleToggleEnabled = async (
    id: Exclude<PersonalDataSourceId, "lark">,
    enabled: boolean
  ) => {
    const previous = drafts[id].enabled
    const scope = captureDatabaseScope()
    setDrafts((prev) => ({ ...prev, [id]: { ...prev[id], enabled } }))
    try {
      if (!scope.isActive()) return
      const updated = await setPersonalSourceEnabled(id, enabled)
      if (!scope.isActive()) return
      if (updated) {
        const probed = await probePersonalDataSource(id, { hostAvailable })
        if (scope.isActive()) setHealthMap((prev) => ({ ...prev, [id]: probed }))
      }
    } catch {
      if (!scope.isActive()) return
      setDrafts((prev) => ({ ...prev, [id]: { ...prev[id], enabled: previous } }))
      toast.error(t("toasts.saveFailed"))
    }
  }

  const handleToggleRadarInclusion = async (id: PersonalDataSourceId, enabled: boolean) => {
    const scope = captureDatabaseScope()
    let previousValue: boolean | undefined
    setRadarSources((prev) => {
      previousValue = prev[id]
      return { ...prev, [id]: enabled }
    })
    const job = radarSaveChainRef.current.then(async () => {
      if (!scope.isActive()) return
      try {
        const current = await getSettings().catch(() => undefined)
        if (!scope.isActive()) return
        const currentRadar = current?.attentionRadar ?? DEFAULT_RADAR_SETTINGS
        const settingsScope = { db: getDb(), assertActive: () => scope.assertActive() }
        await saveSettings(
          {
            attentionRadar: {
              ...currentRadar,
              externalSources: {
                ...(currentRadar.externalSources ?? {}),
                [id]: enabled,
              },
            },
          },
          { scope: settingsScope }
        )
      } catch {
        if (!scope.isActive()) return
        setRadarSources((prev) => ({ ...prev, [id]: previousValue }))
        toast.error(t("toasts.saveFailed"))
      }
    })
    radarSaveChainRef.current = job.catch(() => undefined)
    await job
  }

  return (
    <div className="space-y-4" data-testid="personal-sources-tab">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <h3 className="text-sm font-semibold">{t("title")}</h3>
          <p className="text-xs text-muted-foreground">{t("subtitle")}</p>
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={!hostAvailable || probingId !== null}
          onClick={() => void refreshAll()}
          data-testid="personal-sources-probe-all"
        >
          {probingId === "all" ? (
            <Loader2Icon className="mr-1.5 size-3.5 animate-spin" aria-hidden />
          ) : (
            <RefreshCwIcon className="mr-1.5 size-3.5" aria-hidden />
          )}
          {t("probeAll")}
        </Button>
      </div>

      {!hostAvailable ? (
        <Alert data-testid="personal-sources-host-required">
          <ShieldAlertIcon className="size-4" aria-hidden />
          <AlertDescription className="text-xs">{t("hostRequiredNotice")}</AlertDescription>
        </Alert>
      ) : null}

      <Alert>
        <CheckCircle2Icon className="size-4" aria-hidden />
        <AlertDescription className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <span>{t("outboundGovernanceHint")}</span>
          <Link
            href="/settings?section=connections&connectionsTab=outbound"
            className="font-medium underline underline-offset-2"
            data-testid="personal-sources-outbound-link"
          >
            {t("openOutboundPolicy")}
          </Link>
        </AlertDescription>
      </Alert>

      <div className="grid gap-3 md:grid-cols-2">
        {PERSONAL_DATA_SOURCE_PRESETS.map((preset) => {
          const id = preset.id
          const health = healthMap[id]
          const status: PersonalDataSourceStatus =
            health?.status ?? (hostAvailable ? "unconfigured" : "desktop_required")
          const isMcp = preset.kind === "mcp-stdio" && id !== "lark"
          const mcpDraft = id !== "lark" ? drafts[id] : undefined

          return (
            <Surface
              key={id}
              className="flex flex-col justify-between gap-3 rounded-lg border p-4"
              data-testid={`personal-source-card-${id}`}
            >
              <div className="space-y-3">
                <div className="flex items-start justify-between gap-2">
                  <div className="space-y-0.5">
                    <div className="flex items-center gap-2">
                      <h4 className="text-sm font-medium">{t(`sources.${id}.title`)}</h4>
                      <Badge
                        variant={statusBadgeVariant(status)}
                        className="text-[11px]"
                        data-testid={`personal-source-status-${id}`}
                        data-status={status}
                      >
                        {t(`status.${status}`)}
                      </Badge>
                    </div>
                    <p className="text-xs text-muted-foreground">
                      {t(`sources.${id}.description`)}
                    </p>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-7 px-2 text-xs"
                    disabled={!hostAvailable || probingId !== null}
                    onClick={() => void handleProbeOne(id)}
                    data-testid={`personal-source-probe-${id}`}
                  >
                    {probingId === id ? (
                      <Loader2Icon className="size-3.5 animate-spin" aria-hidden />
                    ) : (
                      t("verifyAction")
                    )}
                  </Button>
                </div>

                {health?.detectedVersion ? (
                  <p className="font-mono text-[11px] text-muted-foreground">
                    {t("detectedVersion", { version: health.detectedVersion })}
                  </p>
                ) : null}
                {health?.verifiedTools?.length && status === "ready" ? (
                  <p
                    className="font-mono text-[11px] text-muted-foreground"
                    data-testid={`personal-source-verified-tools-${id}`}
                  >
                    {t("verifiedToolsCount", { count: health.verifiedTools.length })}
                  </p>
                ) : null}
                {health?.detail && status !== "ready" ? (
                  <p className="rounded bg-muted/50 px-2 py-1 font-mono text-[11px] text-muted-foreground">
                    {health.detail}
                  </p>
                ) : null}

                {radarSources[id] === true ? <SourceLastRead id={id} read={reads?.[id]} /> : null}

                <Surface className="flex items-center justify-between gap-2 rounded-md border bg-muted/10 px-2.5 py-2 text-xs">
                  <Label htmlFor={`source-radar-${id}`} className="text-xs font-medium">
                    {t("includeInRadarLabel")}
                  </Label>
                  <Switch
                    id={`source-radar-${id}`}
                    checked={radarSources[id] === true}
                    disabled={!hostAvailable}
                    onCheckedChange={(checked) => void handleToggleRadarInclusion(id, checked)}
                    data-testid={`personal-source-radar-${id}`}
                  />
                </Surface>

                {id === "lark" ? (
                  <Surface className="space-y-2 rounded-md border bg-muted/20 p-2.5 text-xs">
                    <p className="text-muted-foreground">{t("larkSetupHint")}</p>
                  </Surface>
                ) : isMcp && mcpDraft ? (
                  <Surface className="space-y-2.5 rounded-md border bg-muted/20 p-2.5 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <Label htmlFor={`source-enabled-${id}`} className="text-xs font-medium">
                        {t("allowQueriesLabel")}
                      </Label>
                      <Switch
                        id={`source-enabled-${id}`}
                        checked={mcpDraft.enabled}
                        disabled={!hostAvailable}
                        onCheckedChange={(checked) => void handleToggleEnabled(id, checked)}
                        data-testid={`personal-source-enable-${id}`}
                      />
                    </div>
                    <div className="grid grid-cols-3 gap-2">
                      <div className="space-y-1">
                        <Label htmlFor={`source-cmd-${id}`} className="text-[11px]">
                          {t("commandLabel")}
                        </Label>
                        <Input
                          id={`source-cmd-${id}`}
                          className="h-7 font-mono text-xs"
                          disabled={!hostAvailable}
                          value={mcpDraft.command}
                          onChange={(e) => {
                            markDirty(id)
                            setDrafts((prev) => ({
                              ...prev,
                              [id]: { ...prev[id], command: e.target.value },
                            }))
                          }}
                        />
                      </div>
                      <div className="col-span-2 space-y-1">
                        <Label htmlFor={`source-args-${id}`} className="text-[11px]">
                          {t("argsLabel")}
                        </Label>
                        <Input
                          id={`source-args-${id}`}
                          className="h-7 font-mono text-xs"
                          disabled={!hostAvailable}
                          value={mcpDraft.argsLine}
                          onChange={(e) => {
                            markDirty(id)
                            setDrafts((prev) => ({
                              ...prev,
                              [id]: { ...prev[id], argsLine: e.target.value, argsModified: true },
                            }))
                          }}
                        />
                      </div>
                    </div>
                    {preset.configEnvKey ? (
                      <div className="space-y-1">
                        <Label
                          htmlFor={`source-config-env-${id}`}
                          className="flex items-center gap-1 text-[11px]"
                        >
                          <FileTextIcon className="size-3 text-muted-foreground" aria-hidden />
                          {t("configEnvLabel", { envKey: preset.configEnvKey })}
                        </Label>
                        <Input
                          id={`source-config-env-${id}`}
                          type="text"
                          className="h-7 font-mono text-xs"
                          disabled={!hostAvailable}
                          placeholder={t("configEnvPlaceholder")}
                          value={mcpDraft.configEnvValue}
                          onChange={(e) => {
                            markDirty(id)
                            setDrafts((prev) => ({
                              ...prev,
                              [id]: { ...prev[id], configEnvValue: e.target.value },
                            }))
                          }}
                          data-testid={`personal-source-config-env-${id}`}
                        />
                      </div>
                    ) : null}
                    {preset.secretEnvKey ? (
                      <div className="space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <Label
                            htmlFor={`source-secret-${id}`}
                            className="flex items-center gap-1 text-[11px]"
                          >
                            <KeyRoundIcon className="size-3 text-muted-foreground" aria-hidden />
                            {t("secretLabel", { envKey: preset.secretEnvKey })}
                          </Label>
                          {mcpDraft.hasSavedSecret ? (
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              className="h-5 px-1.5 text-[11px] text-muted-foreground"
                              disabled={!hostAvailable || savingId === id}
                              onClick={() =>
                                void handleSaveMcpSource(preset, { clearSecret: true })
                              }
                              data-testid={`personal-source-clear-secret-${id}`}
                            >
                              {t("clearSecretAction")}
                            </Button>
                          ) : null}
                        </div>
                        <Input
                          id={`source-secret-${id}`}
                          type="password"
                          className="h-7 font-mono text-xs"
                          disabled={!hostAvailable}
                          placeholder={t("secretPlaceholder")}
                          value={mcpDraft.secretValue}
                          onChange={(e) => {
                            markDirty(id)
                            setDrafts((prev) => ({
                              ...prev,
                              [id]: { ...prev[id], secretValue: e.target.value },
                            }))
                          }}
                          data-testid={`personal-source-secret-${id}`}
                        />
                      </div>
                    ) : null}
                    {preset.authCommandHint ? (
                      <div className="space-y-1">
                        <p className="text-[11px] text-muted-foreground">{t("mcpAuthHint")}</p>
                        <code
                          className="block rounded bg-background px-2 py-1 font-mono text-[11px]"
                          data-testid={`personal-source-auth-cmd-${id}`}
                        >
                          {preset.authCommandHint}
                        </code>
                      </div>
                    ) : null}
                  </Surface>
                ) : null}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <a
                  href={preset.docsUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground"
                >
                  {t("docsLink")}
                  <ExternalLinkIcon className="size-3" aria-hidden />
                </a>
                {isMcp ? (
                  <Button
                    type="button"
                    size="sm"
                    className="h-7 px-3 text-xs"
                    disabled={!hostAvailable || savingId === id}
                    onClick={() => void handleSaveMcpSource(preset)}
                    data-testid={`personal-source-save-${id}`}
                  >
                    {savingId === id ? (
                      <Loader2Icon className="mr-1 size-3 animate-spin" aria-hidden />
                    ) : null}
                    {t("saveAndConnect")}
                  </Button>
                ) : null}
              </div>
            </Surface>
          )
        })}
      </div>
    </div>
  )
}
