"use client"

/**
 * ADR-0245 per-workspace grant controls for a paired device (D2.2).
 *
 * Lets an owner grant or revoke file and history access on one of the
 * Host's own workspaces, picked by the id the Host resolves (never typed in),
 * while explicitly stating that Host-level shell/terminal/agent grants bypass
 * file-tool limits unless the workspace runs inside a container sandbox.
 */

import { useCallback, useEffect, useMemo, useState } from "react"
import { useFormatter, useTranslations } from "next-intl"
import { FolderLockIcon, PlusIcon, RefreshCwIcon, ShieldAlertIcon, Trash2Icon } from "lucide-react"
import { toast } from "sonner"

import { Surface } from "@/components/surface/surface"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { useHostAdminReachForCommand } from "@/hooks/connectivity/use-host-admin-reach"
import {
  isDormantHistoryGrant,
  expiresAtFor,
  grantWorkspaceCapability,
  groupWorkspaceGrants,
  isWorkspaceGrantExpired,
  listGrantableWorkspaces,
  listWorkspaceGrants,
  renewedExpiresAt,
  revokeWorkspaceCapability,
  WORKSPACE_CAPABILITIES,
  WORKSPACE_GRANT_DURATIONS,
  type GrantableWorkspace,
  type WorkspaceCapability,
  type WorkspaceGrantDuration,
  type WorkspaceGrantRecord,
} from "@/lib/devices/workspace-grants"
import { ResourceGrantLedger, type ResourceGrantLedgerProps } from "./resource-grant-ledger"

/**
 * A grant row as the Host lists it: with whether it is in effect on the
 * directory its workspace names now (ADR-0245 §2). A grant covers the folder
 * it was made on; the same id re-pointed at another folder (`stale`) or gone
 * from the Host (`missing`) authorizes nothing until it is granted again, and
 * a temporary grant past its expiry (`expired`) authorizes nothing at all.
 */
type ListedGrant = WorkspaceGrantRecord

/** How often the remaining time of a temporary grant is redrawn. */
const EXPIRY_TICK_MS = 30_000

const CAPABILITY_LABEL_KEYS: Record<
  WorkspaceCapability,
  "filesRead" | "filesWrite" | "sessionsRead"
> = {
  "files.read": "filesRead",
  "files.write": "filesWrite",
  "sessions.read": "sessionsRead",
}

export interface WorkspaceGrantsSectionProps {
  deviceId: string
  revoked?: boolean
  /** Test / storybook seams; default to the live Companion RPC helpers. */
  listGrants?: (deviceId: string) => Promise<WorkspaceGrantRecord[]>
  listWorkspaces?: () => Promise<GrantableWorkspace[]>
  grantCapability?: (input: {
    deviceId: string
    workspaceId: string
    capability: WorkspaceCapability
    expiresAt?: number
  }) => Promise<WorkspaceGrantRecord>
  revokeCapability?: (input: {
    deviceId: string
    workspaceId: string
    capability: WorkspaceCapability
  }) => Promise<boolean>
  /** Optional ADR-0272 cross-member short-term resource grant ledger. */
  resourceGrantLedger?: Omit<ResourceGrantLedgerProps, "className">
}

export function WorkspaceGrantsSection({
  deviceId,
  revoked = false,
  listGrants: listGrantsProp,
  listWorkspaces: listWorkspacesProp,
  grantCapability: grantCapabilityProp,
  revokeCapability: revokeCapabilityProp,
  resourceGrantLedger,
}: WorkspaceGrantsSectionProps) {
  const t = useTranslations("devices.access.workspaceGrants")
  const format = useFormatter()
  const reach = useHostAdminReachForCommand("companion_workspace_grants_list")

  const listFn = listGrantsProp ?? listWorkspaceGrants
  const listWorkspacesFn = listWorkspacesProp ?? listGrantableWorkspaces
  const grantFn = grantCapabilityProp ?? grantWorkspaceCapability
  const revokeFn = revokeCapabilityProp ?? revokeWorkspaceCapability

  const [grants, setGrants] = useState<ListedGrant[]>([])
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [workspaces, setWorkspaces] = useState<GrantableWorkspace[]>([])
  const [workspaceId, setWorkspaceId] = useState("")
  const [capability, setCapability] = useState<WorkspaceCapability>("files.read")
  const [duration, setDuration] = useState<WorkspaceGrantDuration>("never")
  const [now, setNow] = useState(() => Date.now())

  const canInteract = Boolean(deviceId) && reach.available && !revoked

  const refresh = useCallback(async () => {
    if (!deviceId || !reach.available) return
    setLoading(true)
    setLoadError(null)
    try {
      const [rows, hostWorkspaces] = await Promise.all([listFn(deviceId), listWorkspacesFn()])
      setGrants(rows)
      setWorkspaces(hostWorkspaces)
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [deviceId, listFn, listWorkspacesFn, reach.available])

  useEffect(() => {
    // Auto-load whenever the Host is reachable (desktop Tauri or paired Owner
    // mobile/web client) or when an explicit loader seam is injected.
    const shouldAutoLoad = Boolean(deviceId) && reach.available
    if (!shouldAutoLoad) return
    let cancelled = false
    void Promise.resolve()
      .then(() => {
        if (!cancelled) {
          setLoading(true)
          setLoadError(null)
        }
        return Promise.all([listFn(deviceId), listWorkspacesFn()])
      })
      .then(([rows, hostWorkspaces]) => {
        if (cancelled) return
        setGrants(rows)
        setWorkspaces(hostWorkspaces)
      })
      .catch((err: unknown) => {
        if (!cancelled) setLoadError(err instanceof Error ? err.message : String(err))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [deviceId, listFn, listGrantsProp, listWorkspacesFn, reach.available])

  const grouped = useMemo(() => Array.from(groupWorkspaceGrants(grants).entries()), [grants])
  const liveGrants = useMemo(
    () =>
      new Map(
        grants
          .filter((grant) => grant.revokedAt == null)
          .map((grant) => [`${grant.workspaceId}:${grant.capability}`, grant])
      ),
    [grants]
  )
  const resourceStates = useMemo(
    () => new Map(Array.from(liveGrants, ([key, grant]) => [key, grant.resourceState])),
    [liveGrants]
  )
  // Redraw the remaining time while any grant is temporary.
  const anyTemporary = useMemo(() => grants.some((grant) => grant.expiresAt != null), [grants])
  useEffect(() => {
    if (!anyTemporary) return
    const timer = window.setInterval(() => setNow(Date.now()), EXPIRY_TICK_MS)
    return () => window.clearInterval(timer)
  }, [anyTemporary])
  const workspaceNames = useMemo(
    () => new Map(workspaces.map((workspace) => [workspace.workspaceId, workspace.displayName])),
    [workspaces]
  )

  const grant = useCallback(
    async (
      targetWorkspaceId: string,
      targetCapability: WorkspaceCapability,
      expiresAt: number | undefined
    ) => {
      setSaving(true)
      try {
        const record: ListedGrant = await grantFn({
          deviceId,
          workspaceId: targetWorkspaceId,
          capability: targetCapability,
          ...(expiresAt !== undefined ? { expiresAt } : {}),
        })
        setNow(Date.now())
        setGrants((prev) => {
          const filtered = prev.filter(
            (item) =>
              !(item.workspaceId === record.workspaceId && item.capability === record.capability)
          )
          return [...filtered, record]
        })
        if (isDormantHistoryGrant(record)) {
          toast.error(t("dormant"))
          return false
        }
        toast.success(
          t("grantedToast", {
            workspaceId: workspaceNames.get(targetWorkspaceId) ?? targetWorkspaceId,
            capability: targetCapability,
          })
        )
        return true
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        toast.error(t("saveError", { error: message }))
        return false
      } finally {
        setSaving(false)
      }
    },
    [deviceId, grantFn, t, workspaceNames]
  )

  const onGrant = useCallback(async () => {
    const trimmed = workspaceId.trim()
    if (!trimmed || !canInteract) return
    if (await grant(trimmed, capability, expiresAtFor(duration))) setWorkspaceId("")
  }, [canInteract, capability, duration, grant, workspaceId])

  /** Grant again on the same terms: a temporary grant gets its term again. */
  const grantAgain = useCallback(
    (targetWorkspaceId: string, targetCapability: WorkspaceCapability) => {
      const existing = liveGrants.get(`${targetWorkspaceId}:${targetCapability}`)
      return grant(
        targetWorkspaceId,
        targetCapability,
        existing ? renewedExpiresAt(existing) : undefined
      )
    },
    [grant, liveGrants]
  )

  const onRevoke = useCallback(
    async (targetWorkspaceId: string, targetCapability: WorkspaceCapability) => {
      if (!canInteract) return
      setSaving(true)
      try {
        await revokeFn({
          deviceId,
          workspaceId: targetWorkspaceId,
          capability: targetCapability,
        })
        setGrants((prev) =>
          prev.filter(
            (item) =>
              !(item.workspaceId === targetWorkspaceId && item.capability === targetCapability)
          )
        )
        toast.success(
          t("revokedToast", {
            workspaceId: workspaceNames.get(targetWorkspaceId) ?? targetWorkspaceId,
            capability: targetCapability,
          })
        )
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        toast.error(t("saveError", { error: message }))
      } finally {
        setSaving(false)
      }
    },
    [canInteract, deviceId, revokeFn, t, workspaceNames]
  )

  return (
    <Surface
      as="section"
      className="space-y-3 rounded-lg border bg-background/40 p-3"
      data-testid="workspace-grants-section"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 space-y-0.5">
          <div className="flex items-center gap-1.5">
            <FolderLockIcon className="size-3.5 text-muted-foreground" aria-hidden="true" />
            <h4 className="text-sm font-medium">{t("title")}</h4>
          </div>
          <p className="text-xs text-muted-foreground">{t("description")}</p>
        </div>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          onClick={() => void refresh()}
          disabled={!reach.available || loading}
          data-testid="workspace-grants-refresh"
        >
          <RefreshCwIcon className="mr-1 size-3.5" aria-hidden="true" />
          {t("refresh")}
        </Button>
      </div>

      <Alert data-testid="workspace-grants-host-level-warning">
        <ShieldAlertIcon className="size-4" aria-hidden="true" />
        <AlertTitle>{t("hostLevelWarningTitle")}</AlertTitle>
        <AlertDescription>{t("hostLevelWarning")}</AlertDescription>
      </Alert>

      {capability === "sessions.read" && (
        <p className="text-xs text-muted-foreground">{t("historyScope")}</p>
      )}
      <div className="grid gap-2 sm:grid-cols-[1fr_auto_auto_auto] sm:items-end">
        <div className="space-y-1">
          <Label htmlFor={`workspace-grant-id-${deviceId}`} className="text-xs">
            {t("workspaceLabel")}
          </Label>
          <NativeSelect
            id={`workspace-grant-id-${deviceId}`}
            value={workspaceId}
            onChange={(event) => setWorkspaceId(event.target.value)}
            disabled={!canInteract || saving || workspaces.length === 0}
            wrapperClassName="w-full"
            data-testid="workspace-grant-workspace-select"
          >
            <NativeSelectOption value="" disabled>
              {t("workspacePlaceholder")}
            </NativeSelectOption>
            {workspaces.map((workspace) => (
              <NativeSelectOption key={workspace.workspaceId} value={workspace.workspaceId}>
                {workspace.displayName}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
        <div className="space-y-1">
          <Label htmlFor={`workspace-grant-cap-${deviceId}`} className="text-xs">
            {t("capabilityLabel")}
          </Label>
          <NativeSelect
            id={`workspace-grant-cap-${deviceId}`}
            value={capability}
            onChange={(event) => setCapability(event.target.value as WorkspaceCapability)}
            disabled={!canInteract || saving}
            wrapperClassName="w-40"
            data-testid="workspace-grant-capability-select"
          >
            {WORKSPACE_CAPABILITIES.map((cap) => (
              <NativeSelectOption key={cap} value={cap}>
                {t(`capabilities.${CAPABILITY_LABEL_KEYS[cap]}`)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
        <div className="space-y-1">
          <Label htmlFor={`workspace-grant-duration-${deviceId}`} className="text-xs">
            {t("durationLabel")}
          </Label>
          <NativeSelect
            id={`workspace-grant-duration-${deviceId}`}
            value={duration}
            onChange={(event) => setDuration(event.target.value as WorkspaceGrantDuration)}
            disabled={!canInteract || saving}
            wrapperClassName="w-36"
            data-testid="workspace-grant-duration-select"
          >
            {WORKSPACE_GRANT_DURATIONS.map((option) => (
              <NativeSelectOption key={option} value={option}>
                {t(`durations.${option}`)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
        <Button
          type="button"
          size="sm"
          onClick={() => void onGrant()}
          disabled={!canInteract || saving || workspaceId.trim().length === 0}
          data-testid="workspace-grant-add-button"
        >
          <PlusIcon className="mr-1 size-3.5" aria-hidden="true" />
          {saving ? t("adding") : t("add")}
        </Button>
      </div>

      {canInteract && !loading && !loadError && workspaces.length === 0 ? (
        <p className="text-xs text-muted-foreground" data-testid="workspace-grants-no-workspaces">
          {t("noWorkspaces")}
        </p>
      ) : null}

      {loadError ? (
        <p className="text-xs text-destructive" data-testid="workspace-grants-error">
          {t("loadError", { error: loadError })}
        </p>
      ) : null}

      {grouped.length === 0 ? (
        <p className="text-xs text-muted-foreground" data-testid="workspace-grants-empty">
          {t("empty")}
        </p>
      ) : (
        <ul className="space-y-2" data-testid="workspace-grants-list">
          {grouped.map(([wsId, caps]) => (
            <li
              key={wsId}
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-background/60 px-2.5 py-2"
              data-testid={`workspace-grant-row-${wsId}`}
            >
              <span className="min-w-0 truncate text-xs font-medium">
                {workspaceNames.get(wsId) ?? <span className="font-mono">{wsId}</span>}
              </span>
              <div className="flex flex-wrap items-center gap-1.5">
                {Array.from(caps).map((cap) => (
                  <Badge
                    key={`${wsId}:${cap}`}
                    variant="secondary"
                    className="gap-1 font-mono text-[10px]"
                  >
                    <span>{cap}</span>
                    {resourceStates.get(`${wsId}:${cap}`) === "stale" ||
                    resourceStates.get(`${wsId}:${cap}`) === "missing" ? (
                      <span
                        className="font-sans text-amber-600 dark:text-amber-400"
                        data-testid={`workspace-grant-${resourceStates.get(`${wsId}:${cap}`)}-${wsId}-${cap}`}
                      >
                        {t(resourceStates.get(`${wsId}:${cap}`) === "stale" ? "stale" : "missing")}
                      </span>
                    ) : null}
                    {resourceStates.get(`${wsId}:${cap}`) === "stale" &&
                    !isDormantHistoryGrant(liveGrants.get(`${wsId}:${cap}`)) ? (
                      <button
                        type="button"
                        className="rounded-sm px-1 font-sans hover:bg-muted disabled:opacity-40"
                        onClick={() => void grantAgain(wsId, cap)}
                        disabled={!canInteract || saving}
                        aria-label={t("regrantAria", {
                          workspaceId: workspaceNames.get(wsId) ?? wsId,
                          capability: cap,
                        })}
                        data-testid={`workspace-grant-regrant-${wsId}-${cap}`}
                      >
                        {t("regrant")}
                      </button>
                    ) : null}
                    {(() => {
                      const listed = liveGrants.get(`${wsId}:${cap}`)
                      if (!listed || listed.expiresAt == null) return null
                      const lapsed = isWorkspaceGrantExpired(listed, now)
                      return (
                        <>
                          <span
                            className={
                              lapsed
                                ? "font-sans text-amber-600 dark:text-amber-400"
                                : "font-sans text-muted-foreground"
                            }
                            data-testid={`workspace-grant-${lapsed ? "expired" : "expires"}-${wsId}-${cap}`}
                          >
                            {lapsed
                              ? t("expired")
                              : t("expiresIn", {
                                  when: format.relativeTime(new Date(listed.expiresAt * 1000), now),
                                })}
                          </span>
                          {!isDormantHistoryGrant(listed) ? (
                            <button
                              type="button"
                              className="rounded-sm px-1 font-sans hover:bg-muted disabled:opacity-40"
                              onClick={() => void grantAgain(wsId, cap)}
                              disabled={!canInteract || saving}
                              aria-label={t("renewAria", {
                                workspaceId: workspaceNames.get(wsId) ?? wsId,
                                capability: cap,
                              })}
                              data-testid={`workspace-grant-renew-${wsId}-${cap}`}
                            >
                              {t("renew")}
                            </button>
                          ) : null}
                        </>
                      )
                    })()}
                    {isDormantHistoryGrant(liveGrants.get(`${wsId}:${cap}`)) ? (
                      <span
                        className="font-sans text-muted-foreground"
                        data-testid={`workspace-grant-dormant-${wsId}-${cap}`}
                      >
                        {t("dormant")}
                      </span>
                    ) : null}
                    <button
                      type="button"
                      className="rounded-sm p-0.5 hover:bg-muted disabled:opacity-40"
                      onClick={() => void onRevoke(wsId, cap)}
                      disabled={!canInteract || saving}
                      aria-label={t("revokeAria", {
                        workspaceId: workspaceNames.get(wsId) ?? wsId,
                        capability: cap,
                      })}
                      data-testid={`workspace-grant-revoke-${wsId}-${cap}`}
                    >
                      <Trash2Icon className="size-3" aria-hidden="true" />
                    </button>
                  </Badge>
                ))}
              </div>
            </li>
          ))}
        </ul>
      )}
      {resourceGrantLedger ? (
        <ResourceGrantLedger {...resourceGrantLedger} className="mt-4" />
      ) : null}
    </Surface>
  )
}
