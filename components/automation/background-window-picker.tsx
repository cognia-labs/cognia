"use client"

import { useEffect, useMemo, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { RefreshCwIcon } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { useRemoteHostActive } from "@/hooks/use-host-profile"
import {
  backgroundWindow,
  desktop,
  type WindowBinding,
  type WindowCandidate,
  type WindowScope,
} from "@/lib/automation/client"
import { parseAutomationError, type ResolvedApplication } from "@/lib/automation/types"
import { getRegionPickerCapabilities, pickWindowArea } from "@/lib/tauri/region-picker"

export function useBackgroundWindowAvailable(enabled: boolean) {
  const remote = useRemoteHostActive()
  const target = useMemo(() => ({ enabled, remote }), [enabled, remote])
  const [supported, setSupported] = useState<typeof target>()
  useEffect(() => {
    if (!target.enabled || target.remote) return
    let current = true
    void backgroundWindow.supported().then((value) => {
      if (current && value) setSupported(target)
    })
    return () => {
      current = false
    }
  }, [target])
  return supported === target
}

/** Keep local labels in the owning pane. Only the Host owns the actual handles. */
type Target = { scope: WindowScope; label: string; expired?: boolean }

export function useBackgroundWindowTargets(owner?: WindowScope) {
  const t = useTranslations("automation.backgroundWindow")
  const [multi, setMulti] = useState<WindowScope>()
  const [selection, setSelection] = useState<{ owner: WindowScope; targets: Target[] }>()
  const [canFrame, setCanFrame] = useState(false)
  const targets = owner && selection?.owner === owner ? selection.targets : []
  const limit = owner && multi === owner ? 4 : 1
  const slot = [1, 2, 3, 4].find(
    (id) => id <= limit && !targets.some(({ scope }) => (scope.slot ?? 1) === id)
  )
  // Keep the first slot wire-compatible with single-window Hosts. A stable
  // scope also prevents an unrelated render from restarting a pending bind.
  const next = useMemo(
    () => (!slot || !owner ? undefined : slot === 1 ? owner : { ...owner, slot }),
    [owner, slot]
  )
  useEffect(() => {
    if (!owner) return
    let alive = true
    // Offered while the picker is switched off too: starting it then says where
    // the switch is.
    void getRegionPickerCapabilities().then(({ platformSupported }) => {
      if (alive) setCanFrame(platformSupported)
    })
    let multiple = false
    const unsubscribe =
      owner.source === "chat"
        ? backgroundWindow.onExpired(({ sessionId, slot = 1 }) => {
            if (sessionId !== owner.sessionId) return
            setSelection((current) =>
              current?.owner === owner
                ? {
                    owner,
                    targets: current.targets.map((target) =>
                      (target.scope.slot ?? 1) === slot ? { ...target, expired: true } : target
                    ),
                  }
                : current
            )
          })
        : undefined
    void backgroundWindow.slotLimit().then(
      (count) => {
        if (!alive || count !== 4) return
        multiple = true
        setMulti(owner)
      },
      () => undefined
    )
    return () => {
      alive = false
      unsubscribe?.()
      const release = multiple ? backgroundWindow.unbindAll(owner) : backgroundWindow.unbind(owner)
      void release.catch(() => undefined)
    }
  }, [owner])

  function add(label: string) {
    if (!owner || !next) return
    // A sibling may have been disconnected while consent was pending.
    setSelection((current) => {
      const entries = current?.owner === owner ? current.targets : []
      const updated = [...entries, { scope: next, label }]
      updated.sort((a, b) => (a.scope.slot ?? 1) - (b.scope.slot ?? 1))
      return { owner, targets: updated }
    })
  }

  function disconnect(scope: WindowScope) {
    if (!owner) return
    setSelection((current) =>
      current?.owner === owner
        ? { owner, targets: current.targets.filter((entry) => entry.scope !== scope) }
        : current
    )
    void backgroundWindow.unbind(scope).catch(() => toast.error(t("failed")))
  }

  /** Have the person frame an area on a chosen window. Whether it is in use now. */
  async function frame(scope: WindowScope) {
    try {
      const picked = await pickWindowArea()
      if (!picked) return false
      await backgroundWindow.frame(scope, picked)
      toast.success(t("areaFramed"))
      return true
    } catch (reason) {
      const elsewhere = parseAutomationError(reason)?.code === "ELEMENT_NOT_FOUND"
      toast.error(t(elsewhere ? "areaElsewhere" : windowError(reason)))
      return false
    }
  }

  function display({ scope, label, expired }: Target) {
    const window = limit > 1 ? t("target", { slot: scope.slot ?? 1, window: label }) : label
    return expired ? t("expired", { window }) : window
  }

  return { targets, limit, next, add, disconnect, canFrame, frame, display }
}

// A Host exception can contain private application text. Only display a known
// category, including when transport loss makes a write outcome unknowable.
export function windowError(error: unknown, writing = false) {
  const parsed = parseAutomationError(error)
  if (parsed?.code === "PERMISSION_DENIED") {
    if (parsed.reason === "Strict window temporarily unavailable") return "temporarilyUnavailable"
    if (parsed.reason === "Strict window operation unavailable") return "restricted"
    if (parsed.reason === "invalid or expired local window request") return "windowInvalidated"
  }
  switch (parsed?.code) {
    case "PERMISSION_DENIED":
    case "WHITELIST_MISS":
      return "permissionDenied"
    case "USER_DECLINED":
      return "declined"
    case "KILL_SWITCH_ACTIVE":
      return "stopped"
    case "UNSUPPORTED_PLATFORM":
      return "unavailable"
    case "ELEMENT_NOT_FOUND":
    case "STALE_ELEMENT":
      return "windowInvalidated"
    default:
      if (writing) return "deliveryUncertain"
      if (error instanceof Error && error.message === "WINDOW_FIND_UNAVAILABLE")
        return "findUnavailable"
      if (
        error instanceof Error &&
        ["WINDOW_INVALIDATED", "WINDOW_NOT_BOUND"].includes(error.message)
      )
        return "windowInvalidated"
      return "failed"
  }
}

interface PickerProps {
  scope: WindowScope
  onBound: (binding: WindowBinding, label: string) => void
}

/** Mounted only after a local user opens the picker. Listing titles is a separate, explicit request. */
export function BackgroundWindowPicker(props: PickerProps) {
  const { source, sessionId, slot } = props.scope
  return <WindowCandidates key={JSON.stringify([source, sessionId, slot ?? 1])} {...props} />
}

function WindowCandidates({ scope, onBound }: PickerProps) {
  const t = useTranslations("automation.backgroundWindow")
  const [apps, setApps] = useState<ResolvedApplication[]>([])
  const [pid, setPid] = useState<number>()
  const [refresh, setRefresh] = useState(0)
  const [windows, setWindows] = useState<WindowCandidate[]>()
  const [busy, setBusy] = useState<"loading" | "binding" | null>("loading")
  const [error, setError] = useState<ReturnType<typeof windowError>>()
  const active = useRef(false)
  const binding = useRef(false)
  useEffect(() => {
    active.current = true
    let cancelled = false
    void desktop.listApps().then(
      (applications) => {
        if (cancelled) return
        const running = applications.filter((app) => app.processId > 0)
        setApps(running)
        setPid(running[0]?.processId)
        setBusy(null)
      },
      (reason) => {
        if (cancelled) return
        setError(windowError(reason))
        setBusy(null)
      }
    )
    return () => {
      cancelled = true
      active.current = false
      // Withdraw even if the native bind is still waiting for consent.
      if (binding.current) void backgroundWindow.unbind(scope).catch(() => undefined)
    }
  }, [scope, refresh])

  async function list() {
    if (!pid || busy) return
    setBusy("loading")
    setWindows(undefined)
    setError(undefined)
    try {
      const candidates = await backgroundWindow.list(scope, pid)
      if (active.current) setWindows(candidates)
    } catch (reason) {
      if (active.current) setError(windowError(reason))
    } finally {
      if (active.current) setBusy(null)
    }
  }

  async function choose(candidateId: string, label: string) {
    if (busy || binding.current) return
    binding.current = true
    setBusy("binding")
    setError(undefined)
    try {
      const result = await backgroundWindow.bind(scope, candidateId)
      binding.current = false
      if (active.current) onBound(result, t("selection", { app: result.appName, window: label }))
    } catch (reason) {
      binding.current = false
      if (!active.current) return
      setError(windowError(reason))
      setWindows(undefined)
      setBusy(null)
    }
  }

  const rows = (windows ?? []).map(({ title, bounds, candidateId, windowNumber }, index) => {
    const name = title?.trim() || t("untitled")
    const dimensions = t("bounds", { ...bounds })
    const label = t("candidate", { number: windowNumber ?? index + 1, title: name })
    return { candidateId, label, dimensions, comparison: JSON.stringify([name, dimensions]) }
  })
  const keys = rows.map((row) => row.comparison)
  const ambiguous = new Set(keys).size !== keys.length

  return (
    <div className="min-w-0 space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <NativeSelect
          native
          wrapperClassName="min-w-0 flex-1"
          aria-label={t("app")}
          disabled={!!busy || !apps.length}
          value={pid ?? ""}
          onChange={(event) => {
            setPid(Number(event.target.value))
            setWindows(undefined)
            setError(undefined)
          }}
        >
          {apps.map((app) => (
            <NativeSelectOption key={app.processId} value={app.processId}>
              {t("appOption", { name: app.displayName, pid: app.processId })}
            </NativeSelectOption>
          ))}
        </NativeSelect>
        <Button
          type="button"
          variant="outline"
          size="icon"
          aria-label={t("refresh")}
          disabled={!!busy}
          onClick={() => {
            setError(undefined)
            setApps([])
            setPid(undefined)
            setWindows(undefined)
            setBusy("loading")
            setRefresh((value) => value + 1)
          }}
        >
          <RefreshCwIcon className="size-4" />
        </Button>
        <Button type="button" disabled={!pid || !!busy} onClick={() => void list()}>
          {t("list")}
        </Button>
      </div>
      <div role="status" className="text-sm text-muted-foreground">
        {busy
          ? t(busy)
          : error
            ? null
            : !apps.length
              ? t("appsEmpty")
              : windows?.length === 0
                ? t("empty")
                : ambiguous
                  ? t("ambiguous")
                  : null}
      </div>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {t(error)}
        </p>
      )}
      {!!rows.length && (
        <div className="max-h-64 overflow-y-auto rounded-md border p-1">
          {rows.map(({ candidateId, label, dimensions, comparison }) => (
            <Button
              key={candidateId}
              type="button"
              variant="ghost"
              className="h-auto w-full flex-col items-start gap-0.5 whitespace-normal text-left"
              disabled={!!busy || keys.indexOf(comparison) !== keys.lastIndexOf(comparison)}
              onClick={() => void choose(candidateId, label)}
            >
              <span className="break-all">{label}</span>
              <span className="text-xs font-normal text-muted-foreground">{dimensions}</span>
            </Button>
          ))}
        </div>
      )}
    </div>
  )
}
