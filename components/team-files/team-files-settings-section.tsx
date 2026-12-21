"use client"

/**
 * Settings → Workspace → Team Files: unified management entry point for
 * each team workspace's storage quota, version retention policy, access tokens,
 * and file activity audit log, plus a deep link to the organization's file
 * sharing policy.
 */

import { writeTextToClipboardOrThrow } from "@/hooks/ui/use-copy"
import { useCallback, useEffect, useRef, useState } from "react"
import { useRouter, useSearchParams } from "next/navigation"
import { useFormatter, useTranslations } from "next-intl"
import { toast } from "sonner"
import {
  ActivityIcon,
  CopyIcon,
  ExternalLinkIcon,
  HardDriveIcon,
  HistoryIcon,
  KeyRoundIcon,
  LogInIcon,
  PlusIcon,
  RotateCwIcon,
  Trash2Icon,
} from "lucide-react"

import { Surface } from "@/components/surface/surface"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Progress } from "@/components/ui/progress"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { useTeamFilesSession } from "@/hooks/team-files/use-team-files-client"
import { useTeamWorkspaces } from "@/hooks/team-files/use-team-workspaces"
import type { CollabMembershipAuditEvent } from "@/lib/collab/client"
import { resolveCurrentCollabContext, type CurrentCollabContext } from "@/lib/collab/runtime-client"
import { settingsHref } from "@/lib/settings/deep-link"
import { formatBytes } from "@/lib/storage/usage"
import { teamFilesErrorCode } from "@/lib/team-files/files-entries"
import type {
  TeamFileIssuedToken,
  TeamFileRetentionMode,
  TeamFileSettings,
  TeamFileToken,
  TeamFileTokenScope,
} from "@/types/team-files"

import { TEAM_FILES_SIGN_IN_HREF } from "./team-files-places"

const GIB = 1024 * 1024 * 1024

export interface TeamFilesSettingsSectionProps {
  /** Override collaboration context resolution (tests). */
  resolveContext?: () => Promise<CurrentCollabContext | null>
  /** Initial workspace id (tests or deep link). */
  initialWorkspaceId?: string
}

function makeIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `tok_${crypto.randomUUID()}`
  }
  return `tok_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`
}

export function TeamFilesSettingsSection({
  resolveContext,
  initialWorkspaceId,
}: TeamFilesSettingsSectionProps = {}) {
  const t = useTranslations("teamFiles")
  const tFiles = useTranslations("files")
  const format = useFormatter()
  const router = useRouter()
  const searchParams = useSearchParams()
  const queryWorkspaceId = initialWorkspaceId ?? searchParams?.get("workspace") ?? undefined

  const session = useTeamFilesSession(resolveContext ? { resolveContext } : {})
  const { view: workspacesView, retry: retryWorkspaces } = useTeamWorkspaces(
    resolveContext ? { resolveContext } : {}
  )

  const workspaces = workspacesView.status === "ready" ? workspacesView.workspaces : []
  const [pickedWorkspaceId, setPickedWorkspaceId] = useState<string | null>(
    queryWorkspaceId ?? null
  )
  const selectedWorkspaceId =
    pickedWorkspaceId && workspaces.some((w) => w.id === pickedWorkspaceId)
      ? pickedWorkspaceId
      : (workspaces[0]?.id ?? null)
  const selectedWorkspace = workspaces.find((w) => w.id === selectedWorkspaceId) ?? null
  const isMaintainer = selectedWorkspace?.role === "maintainer"
  const canIssueWriteToken =
    selectedWorkspace?.role === "maintainer" || selectedWorkspace?.role === "member"

  const [tab, setTab] = useState("storage")
  const [settingsState, setSettingsState] = useState<{
    for: string
    data: TeamFileSettings
  } | null>(null)
  const [settingsSaving, setSettingsSaving] = useState(false)
  const [draftForm, setDraftForm] = useState<{
    for: string
    useDefaultQuota: boolean
    quotaGib: string
    retentionMode: TeamFileRetentionMode
    retentionValue: string
  } | null>(null)

  const [tokensState, setTokensState] = useState<{
    for: string
    items: TeamFileToken[]
  } | null>(null)
  const [tokensReload, setTokensReload] = useState(0)
  const [newTokenName, setNewTokenName] = useState("")
  const [newTokenScope, setNewTokenScope] = useState<TeamFileTokenScope>("read")
  const [issuingToken, setIssuingToken] = useState(false)
  const [issuedSecretState, setIssuedSecretState] = useState<{
    for: string
    issued: TeamFileIssuedToken
  } | null>(null)

  const [activityState, setActivityState] = useState<{
    for: string
    items: CollabMembershipAuditEvent[]
    error: string | null
  } | null>(null)
  const [activityReload, setActivityReload] = useState(0)

  const tFilesRef = useRef(tFiles)
  useEffect(() => {
    tFilesRef.current = tFiles
  }, [tFiles])
  const resolveContextRef = useRef(resolveContext)
  useEffect(() => {
    resolveContextRef.current = resolveContext
  }, [resolveContext])

  const errorText = useCallback((error: unknown) => {
    const code = teamFilesErrorCode(error)
    const translate = tFilesRef.current
    return translate.has(`errors.${code}`)
      ? translate(`errors.${code}`)
      : translate("errors.unknown")
  }, [])

  const scopeKey = session && selectedWorkspaceId ? `${session.scope}|${selectedWorkspaceId}` : ""
  const settings = settingsState?.for === scopeKey ? settingsState.data : null
  const settingsLoading = Boolean(scopeKey) && settings === null
  const tokens = tokensState?.for === scopeKey ? tokensState.items : []
  const tokensLoading = Boolean(scopeKey) && tokensState?.for !== scopeKey
  const issuedSecret = issuedSecretState?.for === scopeKey ? issuedSecretState.issued : null
  const activity = activityState?.for === scopeKey ? activityState.items : []
  const activityError = activityState?.for === scopeKey ? activityState.error : null
  const activityLoading = tab === "activity" && Boolean(scopeKey) && activityState?.for !== scopeKey

  const defaultFormFor = (loaded: TeamFileSettings | null) => ({
    useDefaultQuota: loaded ? loaded.quotaBytes === null : true,
    quotaGib: loaded
      ? String(Math.max(1, Math.round((loaded.quotaBytes ?? loaded.defaultQuotaBytes) / GIB)))
      : "50",
    retentionMode: loaded?.retentionMode ?? ("versions" as TeamFileRetentionMode),
    retentionValue: String(loaded?.retentionValue ?? (loaded?.retentionMode === "days" ? 30 : 20)),
  })
  const formKey = settings ? `${scopeKey}|${settings.revision}` : ""
  const activeForm = draftForm && draftForm.for === formKey ? draftForm : defaultFormFor(settings)
  const { useDefaultQuota, quotaGib, retentionMode, retentionValue } = activeForm
  const patchForm = (
    patch: Partial<{
      useDefaultQuota: boolean
      quotaGib: string
      retentionMode: TeamFileRetentionMode
      retentionValue: string
    }>
  ) => {
    setDraftForm({ for: formKey, ...activeForm, ...patch })
  }

  useEffect(() => {
    if (!session || !selectedWorkspaceId || !scopeKey) return
    let cancelled = false
    session.client
      .settings(selectedWorkspaceId)
      .then((loaded) => {
        if (!cancelled) setSettingsState({ for: scopeKey, data: loaded })
      })
      .catch((error: unknown) => {
        if (!cancelled) toast.error(errorText(error))
      })
    return () => {
      cancelled = true
    }
  }, [session, selectedWorkspaceId, scopeKey, errorText])

  useEffect(() => {
    if (!session || !selectedWorkspaceId || !scopeKey) return
    let cancelled = false
    session.client
      .tokens(selectedWorkspaceId)
      .then((items) => {
        if (!cancelled) setTokensState({ for: scopeKey, items })
      })
      .catch((error: unknown) => {
        if (!cancelled) toast.error(errorText(error))
      })
    return () => {
      cancelled = true
    }
  }, [session, selectedWorkspaceId, scopeKey, tokensReload, errorText])

  useEffect(() => {
    if (tab !== "activity" || !session || !selectedWorkspaceId || !scopeKey) return
    let cancelled = false
    const run = async () => {
      try {
        const context = await (resolveContextRef.current ?? resolveCurrentCollabContext)()
        if (cancelled) return
        if (!context) {
          setActivityState({ for: scopeKey, items: [], error: null })
          return
        }
        const events = await context.client.listAuthorizationAudit(context.orgId, 100, {
          workspaceId: selectedWorkspaceId,
          actionPrefix: "workspace.teamFiles.",
        })
        if (!cancelled) setActivityState({ for: scopeKey, items: events, error: null })
      } catch (error) {
        if (!cancelled) setActivityState({ for: scopeKey, items: [], error: errorText(error) })
      }
    }
    void run()
    return () => {
      cancelled = true
    }
  }, [tab, session, selectedWorkspaceId, scopeKey, activityReload, errorText])

  const saveSettings = async () => {
    if (!session || !selectedWorkspaceId || !settings) return
    const parsedQuota = useDefaultQuota ? null : Math.round(Number(quotaGib) * GIB)
    if (
      parsedQuota !== null &&
      (!Number.isFinite(parsedQuota) || parsedQuota < 0 || parsedQuota > settings.maxQuotaBytes)
    ) {
      toast.error(t("settings.invalidQuota"))
      return
    }
    const parsedRetention = retentionMode === "all" ? null : Math.round(Number(retentionValue))
    if (parsedRetention !== null && (!Number.isFinite(parsedRetention) || parsedRetention <= 0)) {
      toast.error(t("settings.invalidRetention"))
      return
    }
    setSettingsSaving(true)
    try {
      const updated = await session.client.putSettings(selectedWorkspaceId, {
        quotaBytes: parsedQuota,
        retentionMode,
        ...(parsedRetention !== null ? { retentionValue: parsedRetention } : {}),
        baseRevision: settings.revision,
      })
      setSettingsState({ for: scopeKey, data: updated })
      setDraftForm(null)
      toast.success(t("settings.saved"))
    } catch (error) {
      toast.error(errorText(error))
    } finally {
      setSettingsSaving(false)
    }
  }

  const issueToken = async () => {
    if (!session || !selectedWorkspaceId || !newTokenName.trim()) return
    setIssuingToken(true)
    try {
      const issued = await session.client.issueToken(selectedWorkspaceId, {
        name: newTokenName.trim(),
        scope: canIssueWriteToken ? newTokenScope : "read",
        idempotencyKey: makeIdempotencyKey(),
      })
      setIssuedSecretState({ for: scopeKey, issued })
      setNewTokenName("")
      toast.success(t("settings.tokens.issued"))
      setTokensReload((n) => n + 1)
    } catch (error) {
      toast.error(errorText(error))
    } finally {
      setIssuingToken(false)
    }
  }

  const revokeToken = async (tokenId: string) => {
    if (!session || !selectedWorkspaceId) return
    try {
      await session.client.revokeToken(selectedWorkspaceId, tokenId)
      toast.success(t("settings.tokens.revoked"))
      setTokensReload((n) => n + 1)
    } catch (error) {
      toast.error(errorText(error))
    }
  }

  const refreshActivity = () => {
    setActivityState(null)
    setActivityReload((n) => n + 1)
  }

  const copySecret = async () => {
    if (!issuedSecret) return
    try {
      await writeTextToClipboardOrThrow(issuedSecret.secret)
      toast.success(t("settings.tokens.copied"))
    } catch {
      toast.error(tFiles("errors.unknown"))
    }
  }

  const orgPolicyHref = settingsHref("data", {
    focus: "file-sharing-policy",
    params: { dataTab: "backup" },
  })

  if (session === null || workspacesView.status === "signed-out") {
    return (
      <div className="flex flex-col gap-3 py-4" data-testid="team-files-settings-signed-out">
        <p className="text-sm text-muted-foreground">{t("places.signedOut")}</p>
        <Button
          variant="outline"
          size="sm"
          className="w-fit"
          onClick={() => router.push(TEAM_FILES_SIGN_IN_HREF)}
        >
          <LogInIcon className="mr-1.5 size-4" aria-hidden />
          {t("places.signIn")}
        </Button>
      </div>
    )
  }

  if (workspacesView.status === "error") {
    return (
      <div
        className="flex items-center justify-between gap-2 py-4"
        data-testid="team-files-settings-error"
      >
        <p className="text-sm text-muted-foreground">{t("places.failed")}</p>
        <Button variant="outline" size="sm" onClick={retryWorkspaces}>
          <RotateCwIcon className="mr-1.5 size-3.5" aria-hidden />
          {t("places.retry")}
        </Button>
      </div>
    )
  }

  if (workspacesView.status === "loading" || session === undefined) {
    return (
      <p className="py-4 text-sm text-muted-foreground" data-testid="team-files-settings-loading">
        {t("places.loading")}
      </p>
    )
  }

  if (workspaces.length === 0) {
    return (
      <p className="py-4 text-sm text-muted-foreground" data-testid="team-files-settings-empty">
        {t("places.none")}
      </p>
    )
  }

  const usagePct =
    settings && settings.effectiveQuotaBytes > 0
      ? Math.min(100, Math.round((settings.usage.byteCount / settings.effectiveQuotaBytes) * 100))
      : 0

  return (
    <div className="flex flex-col gap-5" data-testid="team-files-settings-section">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="flex min-w-56 flex-col gap-1.5">
          <Label htmlFor="team-files-settings-workspace">{t("settings.workspaceLabel")}</Label>
          <Select
            value={selectedWorkspaceId ?? undefined}
            onValueChange={(value) => setPickedWorkspaceId(value)}
          >
            <SelectTrigger
              id="team-files-settings-workspace"
              data-testid="team-files-settings-workspace"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {workspaces.map((ws) => (
                <SelectItem key={ws.id} value={ws.id}>
                  {ws.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <Button
          variant="outline"
          size="sm"
          onClick={() => router.push(orgPolicyHref)}
          data-testid="team-files-settings-org-policy"
        >
          <ExternalLinkIcon className="mr-1.5 size-3.5" aria-hidden />
          {t("settings.orgPolicyLink")}
        </Button>
      </div>

      <Tabs value={tab} onValueChange={setTab}>
        <TabsList>
          <TabsTrigger value="storage" data-testid="team-files-settings-tab-storage">
            <HardDriveIcon className="mr-1.5 size-3.5" aria-hidden />
            {t("settings.tabs.storage")}
          </TabsTrigger>
          <TabsTrigger value="retention" data-testid="team-files-settings-tab-retention">
            <HistoryIcon className="mr-1.5 size-3.5" aria-hidden />
            {t("settings.tabs.retention")}
          </TabsTrigger>
          <TabsTrigger value="tokens" data-testid="team-files-settings-tab-tokens">
            <KeyRoundIcon className="mr-1.5 size-3.5" aria-hidden />
            {t("settings.tabs.tokens")}
          </TabsTrigger>
          <TabsTrigger value="activity" data-testid="team-files-settings-tab-activity">
            <ActivityIcon className="mr-1.5 size-3.5" aria-hidden />
            {t("settings.tabs.activity")}
          </TabsTrigger>
        </TabsList>

        <TabsContent value="storage" className="mt-4 flex flex-col gap-4">
          {settingsLoading || !settings ? (
            <p className="text-sm text-muted-foreground">{t("places.loading")}</p>
          ) : (
            <>
              <div className="flex flex-col gap-2 rounded-lg border p-4">
                <div className="flex items-center justify-between text-sm">
                  <span className="font-medium">{t("settings.storage.usageTitle")}</span>
                  <span className="text-muted-foreground" data-testid="team-files-settings-usage">
                    {formatBytes(settings.usage.byteCount)} /{" "}
                    {formatBytes(settings.effectiveQuotaBytes)}
                  </span>
                </div>
                <Progress value={usagePct} />
                <div className="flex flex-wrap gap-4 text-xs text-muted-foreground">
                  <span>
                    {t("settings.storage.objectCount", { count: settings.usage.objectCount })}
                  </span>
                  <span>
                    {t("settings.storage.maxFileSize", {
                      size: formatBytes(settings.maxFileBytes),
                    })}
                  </span>
                  <Badge variant={settings.enabled ? "secondary" : "destructive"}>
                    {settings.enabled
                      ? t("settings.storage.policyEnabled")
                      : t("settings.storage.policyDisabled")}
                  </Badge>
                </div>
              </div>

              <div className="flex flex-col gap-3 rounded-lg border p-4">
                <div className="flex items-center gap-2">
                  <Checkbox
                    id="team-files-default-quota"
                    checked={useDefaultQuota}
                    disabled={!isMaintainer || settingsSaving}
                    onCheckedChange={(checked) => patchForm({ useDefaultQuota: checked === true })}
                    data-testid="team-files-settings-default-quota"
                  />
                  <Label htmlFor="team-files-default-quota">
                    {t("settings.storage.useDefaultQuota", {
                      size: formatBytes(settings.defaultQuotaBytes),
                    })}
                  </Label>
                </div>

                {!useDefaultQuota ? (
                  <div className="flex max-w-xs flex-col gap-1.5">
                    <Label htmlFor="team-files-quota-gib">
                      {t("settings.storage.customQuotaGib")}
                    </Label>
                    <Input
                      id="team-files-quota-gib"
                      type="number"
                      min={1}
                      max={Math.floor(settings.maxQuotaBytes / GIB)}
                      value={quotaGib}
                      disabled={!isMaintainer || settingsSaving}
                      onChange={(e) => patchForm({ quotaGib: e.target.value })}
                      data-testid="team-files-settings-quota-input"
                    />
                  </div>
                ) : null}

                {isMaintainer ? (
                  <Button
                    size="sm"
                    className="w-fit"
                    disabled={settingsSaving}
                    onClick={() => void saveSettings()}
                    data-testid="team-files-settings-save-storage"
                  >
                    {t("settings.save")}
                  </Button>
                ) : (
                  <p className="text-xs text-muted-foreground">{t("settings.maintainerOnly")}</p>
                )}
              </div>
            </>
          )}
        </TabsContent>

        <TabsContent value="retention" className="mt-4 flex flex-col gap-4">
          {settingsLoading || !settings ? (
            <p className="text-sm text-muted-foreground">{t("places.loading")}</p>
          ) : (
            <div className="flex flex-col gap-4 rounded-lg border p-4">
              <div className="flex max-w-xs flex-col gap-1.5">
                <Label htmlFor="team-files-retention-mode">
                  {t("settings.retention.modeLabel")}
                </Label>
                <Select
                  value={retentionMode}
                  disabled={!isMaintainer || settingsSaving}
                  onValueChange={(value) =>
                    patchForm({ retentionMode: value as TeamFileRetentionMode })
                  }
                >
                  <SelectTrigger
                    id="team-files-retention-mode"
                    data-testid="team-files-settings-retention-mode"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="versions">
                      {t("settings.retention.modes.versions")}
                    </SelectItem>
                    <SelectItem value="days">{t("settings.retention.modes.days")}</SelectItem>
                    <SelectItem value="all">{t("settings.retention.modes.all")}</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              {retentionMode !== "all" ? (
                <div className="flex max-w-xs flex-col gap-1.5">
                  <Label htmlFor="team-files-retention-value">
                    {retentionMode === "days"
                      ? t("settings.retention.daysLabel")
                      : t("settings.retention.versionsLabel")}
                  </Label>
                  <Input
                    id="team-files-retention-value"
                    type="number"
                    min={1}
                    value={retentionValue}
                    disabled={!isMaintainer || settingsSaving}
                    onChange={(e) => patchForm({ retentionValue: e.target.value })}
                    data-testid="team-files-settings-retention-value"
                  />
                </div>
              ) : null}

              {isMaintainer ? (
                <Button
                  size="sm"
                  className="w-fit"
                  disabled={settingsSaving}
                  onClick={() => void saveSettings()}
                  data-testid="team-files-settings-save-retention"
                >
                  {t("settings.save")}
                </Button>
              ) : (
                <p className="text-xs text-muted-foreground">{t("settings.maintainerOnly")}</p>
              )}
            </div>
          )}
        </TabsContent>

        <TabsContent value="tokens" className="mt-4 flex flex-col gap-4">
          <div className="flex flex-wrap items-end gap-2 rounded-lg border p-4">
            <div className="flex min-w-44 flex-1 flex-col gap-1.5">
              <Label htmlFor="team-files-token-name">{t("settings.tokens.nameLabel")}</Label>
              <Input
                id="team-files-token-name"
                value={newTokenName}
                placeholder={t("settings.tokens.namePlaceholder")}
                onChange={(e) => setNewTokenName(e.target.value)}
                data-testid="team-files-token-name"
              />
            </div>
            <div className="flex w-40 flex-col gap-1.5">
              <Label htmlFor="team-files-token-scope">{t("settings.tokens.scopeLabel")}</Label>
              <Select
                value={canIssueWriteToken ? newTokenScope : "read"}
                onValueChange={(value) => setNewTokenScope(value as TeamFileTokenScope)}
              >
                <SelectTrigger id="team-files-token-scope" data-testid="team-files-token-scope">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="read">{t("settings.tokens.scopes.read")}</SelectItem>
                  {canIssueWriteToken ? (
                    <SelectItem value="read_write">
                      {t("settings.tokens.scopes.read_write")}
                    </SelectItem>
                  ) : null}
                </SelectContent>
              </Select>
            </div>
            <Button
              size="sm"
              disabled={issuingToken || !newTokenName.trim()}
              onClick={() => void issueToken()}
              data-testid="team-files-token-issue"
            >
              <PlusIcon className="mr-1.5 size-3.5" aria-hidden />
              {t("settings.tokens.create")}
            </Button>
          </div>

          {issuedSecret ? (
            <Surface
              className="flex flex-col gap-2 rounded-lg border border-amber-500/40 bg-amber-500/5 p-3"
              data-testid="team-files-token-secret"
            >
              <p className="text-xs font-medium">{t("settings.tokens.copyOnceHint")}</p>
              <div className="flex items-center gap-2">
                <code className="flex-1 truncate rounded bg-muted px-2 py-1 text-xs">
                  {issuedSecret.secret}
                </code>
                <Button size="sm" variant="outline" onClick={() => void copySecret()}>
                  <CopyIcon className="mr-1 size-3.5" aria-hidden />
                  {t("settings.tokens.copy")}
                </Button>
              </div>
            </Surface>
          ) : null}

          {tokensLoading ? (
            <p className="text-sm text-muted-foreground">{t("places.loading")}</p>
          ) : tokens.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t("settings.tokens.empty")}</p>
          ) : (
            <ul className="flex flex-col gap-2" data-testid="team-files-token-list">
              {tokens.map((tok) => (
                <li
                  key={tok.id}
                  className="flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-sm"
                  data-testid={`team-files-token-${tok.id}`}
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="truncate font-medium">{tok.name}</span>
                      <Badge variant="outline">{t(`settings.tokens.scopes.${tok.scope}`)}</Badge>
                      {tok.revokedAt ? (
                        <Badge variant="secondary">{t("settings.tokens.revokedBadge")}</Badge>
                      ) : null}
                    </div>
                    <p className="text-xs text-muted-foreground">
                      {t("settings.tokens.expiresAt", {
                        date: format.dateTime(tok.expiresAt, { dateStyle: "medium" }),
                      })}
                    </p>
                  </div>
                  {!tok.revokedAt ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="text-destructive hover:text-destructive"
                      onClick={() => void revokeToken(tok.id)}
                      data-testid={`team-files-token-revoke-${tok.id}`}
                    >
                      <Trash2Icon className="mr-1 size-3.5" aria-hidden />
                      {t("settings.tokens.revoke")}
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </TabsContent>

        <TabsContent value="activity" className="mt-4 flex flex-col gap-3">
          <div className="flex items-center justify-between">
            <p className="text-xs text-muted-foreground">{t("settings.activity.description")}</p>
            <Button
              size="sm"
              variant="outline"
              disabled={activityLoading}
              onClick={() => refreshActivity()}
              data-testid="team-files-activity-refresh"
            >
              <RotateCwIcon className="mr-1.5 size-3.5" aria-hidden />
              {t("places.retry")}
            </Button>
          </div>
          {activityLoading ? (
            <p className="text-sm text-muted-foreground">{t("places.loading")}</p>
          ) : activityError ? (
            <p className="text-sm text-destructive" data-testid="team-files-activity-error">
              {activityError}
            </p>
          ) : activity.length === 0 ? (
            <p className="text-sm text-muted-foreground" data-testid="team-files-activity-empty">
              {t("settings.activity.empty")}
            </p>
          ) : (
            <ul className="flex flex-col gap-1.5" data-testid="team-files-activity-list">
              {activity.map((event) => (
                <li
                  key={event.id}
                  className="flex items-center justify-between gap-2 rounded-md border px-3 py-2 text-xs"
                >
                  <div className="min-w-0">
                    <span className="font-medium">{event.action}</span>
                    <span className="ml-2 text-muted-foreground">{event.actorUserId}</span>
                  </div>
                  <span className="shrink-0 text-muted-foreground">
                    {format.dateTime(event.createdAt, { dateStyle: "medium", timeStyle: "short" })}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </TabsContent>
      </Tabs>
    </div>
  )
}

export default TeamFilesSettingsSection
