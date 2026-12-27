"use client"

/**
 * Settings → Network Proxy → General. Lets the user choose the proxy mode
 * (Off / Manual / Auto), pick a protocol, fill in host/port, optionally
 * supply credentials, and curate the bypass list.
 *
 * Text fields (host / port / credentials) are edited against **local draft
 * state** and only persisted on blur / Enter — not on every keystroke.
 * Persisting each keystroke round-trips through Dexie asynchronously; binding
 * the controlled `value` straight to that lagging store value dropped
 * characters and reverted the field mid-typing. Discrete controls (mode,
 * protocol, WebSocket toggle, bypass list) persist immediately since they
 * don't suffer the same lag.
 *
 * Every change goes through `saveNetworkProxy`, which stores it and puts it in
 * force. The policy belongs to the desktop app's own process, so everywhere
 * else the form is read-only.
 */

import { useTranslations } from "next-intl"
import { useEffect, useRef, useState } from "react"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { Badge } from "@/components/ui/badge"
import { toast } from "sonner"

import { ProxyApplicationStatus } from "@/components/settings/network/proxy-application-status"
import { useNetworkSnapshot } from "@/hooks/use-network-snapshot"
import { isMainAppWindow } from "@/lib/platform/window-role"
import { isTauri } from "@/lib/tauri"
import {
  enableAutoProxy,
  hasProxyPassword,
  saveNetworkProxy,
  updateProxyPassword,
  useNetworkProxy,
  type AutoProxyOutcome,
} from "@/stores/network-proxy"
import type {
  ProxyMode,
  ProxyProtocol,
  SystemProxyEndpoint,
  SystemProxySnapshot,
} from "@/types/network/proxy"
import {
  importBypassEntries,
  validateProxyHost,
  validateProxyPort,
  type ProxyHostRejection,
} from "@/lib/network/proxy-config"

const MODE_VALUES: ProxyMode[] = ["off", "manual", "auto"]
const PROTOCOL_VALUES: ProxyProtocol[] = ["http", "https", "socks5"]

/** The endpoint a sync copies. The app has one proxy for every kind of target. */
function endpointToSync(
  snapshot: SystemProxySnapshot | null | undefined
): (SystemProxyEndpoint & { protocol: ProxyProtocol }) | null {
  if (!snapshot?.enabled) return null
  // The "HTTPS" row of a system names the proxy for https:// targets, which is
  // itself spoken to in HTTP.
  const web = snapshot.https ?? snapshot.http
  if (web) return { ...web, protocol: "http" }
  return snapshot.socks ? { ...snapshot.socks, protocol: "socks5" } : null
}

/** Whether the system sends different kinds of targets to different proxies. */
function splitsByTarget({ http, https, socks }: SystemProxySnapshot): boolean {
  const places = [http, https, socks].filter((row) => row !== undefined)
  return new Set(places.map((row) => `${row.host}:${row.port}`)).size > 1
}

export function NetworkGeneralTab() {
  const t = useTranslations("settings.network")
  const cfg = useNetworkProxy()
  const editable = isTauri() && isMainAppWindow()
  const { snapshot: netSnapshot } = useNetworkSnapshot()
  const sysProxy = netSnapshot.systemProxy
  const activeTunnels = netSnapshot.activeTunnels

  const [bypassDraft, setBypassDraft] = useState("")
  const [bypassError, setBypassError] = useState<string | null>(null)
  /** Rules of the last system sync that this app's list cannot express. */
  const [droppedRules, setDroppedRules] = useState<string[]>([])

  /** Which mode choice is the latest: a scan started by an earlier one gives way. */
  const modeChoice = useRef(0)
  const [scanning, setScanning] = useState(false)
  const [autoNotice, setAutoNotice] = useState<AutoProxyOutcome | "failed" | null>(null)

  // Local drafts for the free-text fields. Kept out of the store while typing
  // so the controlled inputs don't lag behind the async Dexie write.
  const [hostError, setHostError] = useState<ProxyHostRejection | null>(null)
  const [portError, setPortError] = useState(false)
  const [hostDraft, setHostDraft] = useState(cfg.host)
  const [portDraft, setPortDraft] = useState(cfg.port ? String(cfg.port) : "")
  const [usernameDraft, setUsernameDraft] = useState(cfg.username ?? "")
  const [passwordDraft, setPasswordDraft] = useState("")
  const [passwordIntent, setPasswordIntent] = useState<"keep" | "replace">("keep")
  const [credentialConfigured, setCredentialConfigured] = useState(false)
  const [credentialError, setCredentialError] = useState(false)
  /** The password was changed, and the proxy settings were refused all the same. */
  const [credentialNotice, setCredentialNotice] = useState<"saved" | "cleared" | null>(null)

  // Re-sync drafts whenever the persisted values change from *outside* this
  // tab (Detection-tab Apply, startup auto-detect). Firing on the concrete
  // field values — not object identity — avoids clobbering an in-progress edit
  // on unrelated re-renders while still catching external updates.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- intentional: sync drafts from external store changes
    setHostDraft(cfg.host)
    setPortDraft(cfg.port ? String(cfg.port) : "")
    setUsernameDraft(cfg.username ?? "")
  }, [cfg.host, cfg.port, cfg.username])

  // Without a username no password is ever used, so the keyring is not opened
  // just to draw this form.
  const hasUsername = Boolean(cfg.username)
  useEffect(() => {
    if (!editable || !hasUsername) return
    let cancelled = false
    void hasProxyPassword()
      .then((configured) => {
        if (!cancelled) setCredentialConfigured(configured)
      })
      .catch(() => {
        if (!cancelled) setCredentialError(true)
      })
    return () => {
      cancelled = true
    }
  }, [editable, hasUsername])

  const chooseMode = async (mode: ProxyMode) => {
    const choice = ++modeChoice.current
    const isLatest = () => modeChoice.current === choice
    setAutoNotice(null)
    setScanning(mode === "auto")
    if (mode !== "auto") {
      await saveNetworkProxy({ mode })
      return
    }
    try {
      const outcome = await enableAutoProxy(isLatest)
      if (isLatest()) setAutoNotice(outcome)
    } catch {
      if (isLatest()) setAutoNotice("failed")
    } finally {
      if (isLatest()) setScanning(false)
    }
  }

  // Commit helpers — only persist when the draft actually differs from the
  // stored value so a plain focus/blur doesn't churn the store.
  //
  // Validation runs on commit, not on every keystroke: a half-typed host is
  // not an error yet. A rejected value is still stored — refusing to persist
  // would silently discard what the user typed and leave the field showing a
  // value the app does not have. Instead it is saved, `isProxyActive` treats
  // it as inactive, and the message below says which part is wrong.
  //
  // These were previously accepted outright. `http://proxy` became
  // `http://http://proxy:8080`, `proxy:8080` produced a double port, and both
  // surfaced much later as an opaque connection failure.
  const commitHost = () => {
    const verdict = validateProxyHost(hostDraft)
    setHostError(verdict.ok ? null : verdict.reason)
    if (hostDraft !== cfg.host) void saveNetworkProxy({ host: hostDraft })
  }
  const commitPort = () => {
    const text = portDraft.trim()
    const port = Number(text)
    // Empty is "unset", not an error — that is how a user clears the field.
    // Anything else that is no port stays in the draft: storing the nearest
    // valid number would send every request to a port nobody chose.
    const valid = text === "" || (/^\d+$/.test(text) && validateProxyPort(port))
    setPortError(!valid)
    if (valid && port !== cfg.port) void saveNetworkProxy({ port })
  }
  const commitUsername = () => {
    const next = usernameDraft || undefined
    if (next !== (cfg.username || undefined)) void saveNetworkProxy({ username: next })
  }
  const changePassword = async (mutation: Parameters<typeof updateProxyPassword>[0]) => {
    setCredentialNotice(null)
    try {
      const { configured, applied } = await updateProxyPassword(mutation)
      setCredentialConfigured(configured)
      setPasswordDraft("")
      setPasswordIntent("keep")
      setCredentialError(false)
      if (!applied) setCredentialNotice(configured ? "saved" : "cleared")
    } catch {
      setCredentialError(true)
    }
  }
  const commitPassword = async () => {
    if (passwordIntent !== "replace" || !passwordDraft) return
    await changePassword({ kind: "replace", value: passwordDraft })
  }

  const addBypass = async () => {
    const { entries, unsupported } = importBypassEntries(bypassDraft.split(/[,;\s]+/))
    setBypassError(unsupported.length > 0 ? unsupported.join(", ") : null)
    // What could not be added stays in the field to be corrected.
    setBypassDraft(unsupported.join(", "))
    if (entries.length === 0) return
    await saveNetworkProxy((current) => ({
      bypass: [...new Set([...current.bypass, ...entries])],
    }))
  }

  const removeBypass = async (entry: string) => {
    await saveNetworkProxy((current) => ({
      bypass: current.bypass.filter((existing) => existing !== entry),
    }))
  }

  const osEndpoint = endpointToSync(sysProxy)

  const syncFromOsProxy = async () => {
    if (!osEndpoint || !sysProxy) return
    modeChoice.current += 1
    setScanning(false)
    setAutoNotice(null)
    const { entries, unsupported } = importBypassEntries(sysProxy.bypass, sysProxy.source)
    // Persist as `manual` so startup `maybeAutoDetectProxy()` (which only
    // rewrites `mode: "auto"`) never silently replaces the synced OS endpoint.
    const applied = await saveNetworkProxy((current) => ({
      ...osEndpoint,
      mode: "manual",
      bypass: [...new Set([...current.bypass, ...entries])],
      lastDetectedAt: Date.now(),
    }))
    setDroppedRules(unsupported)
    if (applied) toast.success(t("systemSummary.followSystemDone"))
    else toast.error(t("systemSummary.followSystemRefused"))
  }

  const disabled = !editable || cfg.mode === "off"

  return (
    <div className="space-y-6">
      {!editable && (
        <p
          className="rounded-md border bg-muted/40 p-3 text-xs text-muted-foreground"
          role="note"
          data-testid="network-read-only"
        >
          {t("readOnly")}
        </p>
      )}
      {editable && (osEndpoint || sysProxy?.pacUrl || activeTunnels.length > 0) && (
        <div
          className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-muted/40 p-3 text-xs"
          data-testid="network-system-summary"
        >
          <div className="min-w-0 flex-1 space-y-1">
            {osEndpoint && sysProxy && (
              <p className="font-medium">
                {t("systemSummary.osProxyActive", {
                  endpoint: `${osEndpoint.host}:${osEndpoint.port}`,
                  source: t(`systemSummary.source.${sysProxy.source}`),
                })}
              </p>
            )}
            {sysProxy?.pacUrl && (
              <p className="text-muted-foreground" data-testid="network-system-pac">
                {t(osEndpoint ? "systemSummary.pacWithEndpoint" : "systemSummary.pacOnly")}
              </p>
            )}
            {osEndpoint && sysProxy && splitsByTarget(sysProxy) && (
              <p className="text-muted-foreground" data-testid="network-system-split">
                {t("systemSummary.splitByTarget", {
                  endpoint: `${osEndpoint.host}:${osEndpoint.port}`,
                })}
              </p>
            )}
            {osEndpoint && (
              <p className="text-muted-foreground">{t("systemSummary.snapshotHint")}</p>
            )}
            {activeTunnels.length > 0 && (
              <p className="text-muted-foreground">
                {t("systemSummary.tunnels", {
                  tunnels: activeTunnels.map((tun) => `${tun.name} (${tun.kind})`).join(", "),
                })}
              </p>
            )}
          </div>
          {osEndpoint && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => void syncFromOsProxy()}
              data-testid="network-sync-os-proxy"
            >
              {t("systemSummary.followSystem")}
            </Button>
          )}
          {droppedRules.length > 0 && (
            <p
              className="w-full text-destructive"
              role="status"
              data-testid="network-dropped-rules"
            >
              {t("systemSummary.droppedRules", { rules: droppedRules.join(", ") })}
            </p>
          )}
        </div>
      )}
      <ProxyApplicationStatus />
      {/* Mode */}
      <div className="space-y-2">
        <Label className="text-sm">{t("modeLabel")}</Label>
        <RadioGroup
          value={scanning ? "auto" : cfg.mode}
          onValueChange={(v) => void chooseMode(v as ProxyMode)}
          disabled={!editable}
          className="flex flex-col gap-2"
        >
          {MODE_VALUES.map((m) => (
            <label key={m} className="flex items-center gap-2 cursor-pointer">
              <RadioGroupItem value={m} id={`network-proxy-mode-${m}`} />
              <span className="text-sm">{t(`mode.${m}`)}</span>
              <span className="text-xs text-muted-foreground">{t(`modeHint.${m}`)}</span>
            </label>
          ))}
        </RadioGroup>
        {scanning && (
          <p className="text-xs text-muted-foreground" role="status">
            {t("autoMode.scanning")}
          </p>
        )}
        {(autoNotice === "kept" || autoNotice === "not-found" || autoNotice === "failed") && (
          <p
            className={
              autoNotice === "kept" ? "text-xs text-muted-foreground" : "text-xs text-destructive"
            }
            role={autoNotice === "kept" ? "status" : "alert"}
            data-testid="network-auto-notice"
          >
            {t(`autoMode.${autoNotice}`, { endpoint: `${cfg.host}:${cfg.port}` })}
          </p>
        )}
      </div>

      {/* Protocol */}
      <div className="space-y-2">
        <Label className="text-sm">{t("form.protocol")}</Label>
        <Select
          value={cfg.protocol}
          onValueChange={(v) => void saveNetworkProxy({ protocol: v as ProxyProtocol })}
          disabled={disabled}
        >
          <SelectTrigger className="w-48">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {PROTOCOL_VALUES.map((p) => (
              <SelectItem key={p} value={p}>
                {p.toUpperCase()}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      {/* Host + Port */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <div className="space-y-2 sm:col-span-2">
          <Label className="text-sm">{t("form.host")}</Label>
          <Input
            value={hostDraft}
            onChange={(e) => setHostDraft(e.target.value)}
            onBlur={commitHost}
            onKeyDown={(e) => {
              if (e.key === "Enter") e.currentTarget.blur()
            }}
            placeholder="127.0.0.1"
            disabled={disabled}
            aria-invalid={hostError !== null}
            aria-describedby={hostError ? "proxy-host-error" : undefined}
            aria-label={t("form.host")}
          />
          {hostError ? (
            <p id="proxy-host-error" role="alert" className="text-destructive text-xs">
              {t(`form.hostError.${hostError}`)}
            </p>
          ) : null}
        </div>
        <div className="space-y-2">
          <Label className="text-sm">{t("form.port")}</Label>
          <Input
            // Not `type="number"`: it reports "12x" as empty, which would clear the port.
            inputMode="numeric"
            value={portDraft}
            onChange={(e) => setPortDraft(e.target.value)}
            onBlur={commitPort}
            onKeyDown={(e) => {
              if (e.key === "Enter") e.currentTarget.blur()
            }}
            placeholder="7890"
            disabled={disabled}
            aria-invalid={portError}
            aria-describedby={portError ? "proxy-port-error" : undefined}
            aria-label={t("form.port")}
          />
          {portError ? (
            <p id="proxy-port-error" role="alert" className="text-destructive text-xs">
              {t("form.portError")}
            </p>
          ) : null}
        </div>
      </div>

      {/* Auth */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div className="space-y-2">
          <Label className="text-sm">{t("form.username")}</Label>
          <Input
            value={usernameDraft}
            onChange={(e) => setUsernameDraft(e.target.value)}
            onBlur={commitUsername}
            onKeyDown={(e) => {
              if (e.key === "Enter") e.currentTarget.blur()
            }}
            placeholder={t("form.optionalPlaceholder")}
            disabled={disabled}
            aria-label={t("form.username")}
            autoComplete="new-password"
          />
        </div>
        <div className="space-y-2">
          <Label className="text-sm">{t("form.password")}</Label>
          <Input
            type="password"
            value={passwordDraft}
            onChange={(e) => {
              setPasswordDraft(e.target.value)
              setPasswordIntent(e.target.value ? "replace" : "keep")
            }}
            onBlur={() => void commitPassword()}
            onKeyDown={(e) => {
              if (e.key === "Enter") e.currentTarget.blur()
            }}
            placeholder={
              credentialConfigured
                ? t("form.passwordConfiguredPlaceholder")
                : t("form.optionalPlaceholder")
            }
            disabled={disabled}
            aria-label={t("form.password")}
            autoComplete="off"
          />
          {credentialConfigured && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={disabled}
              onClick={() => void changePassword({ kind: "clear" })}
              aria-label={t("form.clearPassword")}
            >
              {t("form.clearPassword")}
            </Button>
          )}
          {credentialError && (
            <p role="alert" className="text-xs text-destructive">
              {t("form.passwordKeyringError")}
            </p>
          )}
          {credentialNotice && (
            <p role="status" className="text-xs text-muted-foreground">
              {t(`form.passwordNotice.${credentialNotice}`)}
            </p>
          )}
        </div>
      </div>

      {/* WebSocket toggle */}
      <div className="flex items-center justify-between rounded-md border p-3">
        <div className="space-y-0.5">
          <Label className="text-sm">{t("form.proxyWebsocketsLabel")}</Label>
          <p className="text-xs text-muted-foreground">{t("form.proxyWebsocketsHint")}</p>
        </div>
        <Switch
          checked={cfg.proxyWebsockets}
          onCheckedChange={(v) => void saveNetworkProxy({ proxyWebsockets: v })}
          disabled={disabled}
          aria-label={t("form.proxyWebsocketsLabel")}
        />
      </div>

      {/* Bypass list */}
      <div className="space-y-2">
        <Label className="text-sm">{t("form.bypass")}</Label>
        <p className="text-xs text-muted-foreground">{t("form.bypassHint")}</p>
        <div className="flex gap-2">
          <Input
            value={bypassDraft}
            onChange={(e) => setBypassDraft(e.target.value)}
            placeholder={/* i18n-exempt: technical domain suffix example */ ".internal"}
            disabled={disabled}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault()
                void addBypass()
              }
            }}
            aria-label={t("form.bypass")}
            aria-invalid={bypassError !== null}
            aria-describedby={bypassError ? "proxy-bypass-error" : undefined}
          />
          <Button onClick={() => void addBypass()} disabled={disabled || !bypassDraft.trim()}>
            {t("form.addBypass")}
          </Button>
        </div>
        {bypassError && (
          <p id="proxy-bypass-error" role="alert" className="text-xs text-destructive">
            {t("form.bypassError", { rules: bypassError })}
          </p>
        )}
        <div className="flex flex-wrap gap-2 pt-1">
          {cfg.bypass.map((entry) => (
            <Badge
              key={entry}
              variant="secondary"
              className="cursor-pointer"
              onClick={() => !disabled && void removeBypass(entry)}
              role="button"
              aria-label={t("form.removeBypass", { entry })}
            >
              {entry} <span className="ml-1 text-muted-foreground">×</span>
            </Badge>
          ))}
        </div>
      </div>
    </div>
  )
}
