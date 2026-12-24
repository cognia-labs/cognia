"use client"

/**
 * A member's own desktop on their organization's Host (ADR-0276): ask for one,
 * open it, end it.
 *
 *  * **Terms before consent.** The offer says how long it runs, when it stops
 *    by itself, what is kept and who can see what. Nothing starts until the
 *    member accepts exactly that offer.
 *  * **Opening is resuming.** A paused desktop goes on when its member opens
 *    it. The viewer never wakes one by itself (`orgDesktopOpener`).
 *  * **Told before it stops.** Pausing keeps programs open; shutting down
 *    closes them, so both are announced while there is time to act.
 */

import { useFormatter, useNow, useTranslations } from "next-intl"
import { useState } from "react"

import { NativeDesktopViewer } from "@/components/devices/remote-desktop/native-desktop-viewer"
import { Alert, AlertDescription } from "@/components/ui/alert"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import type { NativeFrameStreamDeps } from "@/lib/remote-desktop/native-stream"
import {
  acceptDesktop,
  deleteMyDisk,
  endDesktop,
  offerDesktop,
  ORG_DESKTOP_SECONDS,
  ORG_DESKTOP_WARNING_MS,
  orgDesktopOpener,
  orgDesktopRefusal,
  orgDesktopTarget,
  runningMs,
  type OrgDesktop,
  type OrgDesktopDisk,
  type OrgDesktopOffer,
} from "@/lib/remote-host/org-desktops"

import { MyDisk } from "./my-disk"
import { useDesktopError, type DesktopPhase, desktopPhase } from "./org-desktop-text"

export interface MyDesktopPanelDeps {
  offer?: typeof offerDesktop
  accept?: typeof acceptDesktop
  end?: typeof endDesktop
  opener?: typeof orgDesktopOpener
  removeDisk?: typeof deleteMyDisk
}

const PHASE_VARIANT: Record<DesktopPhase, "default" | "secondary" | "destructive"> = {
  starting: "secondary",
  running: "default",
  paused: "secondary",
  ending: "secondary",
  attention: "destructive",
}

export function MyDesktopPanel({
  hostRef,
  desktops,
  disk,
  onChanged,
  deps = {},
}: {
  hostRef: string
  desktops: OrgDesktop[]
  disk: OrgDesktopDisk | null
  /** Read the list again; resolves once it is on screen. */
  onChanged: () => Promise<void>
  deps?: MyDesktopPanelDeps
}) {
  const t = useTranslations("devices.orgDesktops.mine")
  return (
    <div className="space-y-2" data-testid="org-desktops-mine">
      <h3 className="text-xs font-medium text-muted-foreground uppercase">{t("title")}</h3>
      {desktops.length > 0 ? (
        desktops.map((desktop) => (
          <DesktopCard
            key={`${desktop.id}:${desktop.generation}`}
            hostRef={hostRef}
            desktop={desktop}
            onChanged={onChanged}
            deps={deps}
          />
        ))
      ) : (
        <>
          <RequestForm hostRef={hostRef} onChanged={onChanged} deps={deps} />
          {disk ? (
            <MyDisk hostRef={hostRef} disk={disk} onChanged={onChanged} remove={deps.removeDisk} />
          ) : null}
        </>
      )}
    </div>
  )
}

function RequestForm({
  hostRef,
  onChanged,
  deps,
}: {
  hostRef: string
  onChanged: () => Promise<void>
  deps: MyDesktopPanelDeps
}) {
  const t = useTranslations("devices.orgDesktops.mine")
  const format = useFormatter()
  const explain = useDesktopError()
  const now = useNow({ updateInterval: 5_000 })
  const [seconds, setSeconds] = useState<number>(
    ORG_DESKTOP_SECONDS[ORG_DESKTOP_SECONDS.length - 1]!
  )
  const [offer, setOffer] = useState<OrgDesktopOffer | null>(null)
  const [agreed, setAgreed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const forget = () => {
    setOffer(null)
    setAgreed(false)
  }
  const run = async (work: () => Promise<void>) => {
    setBusy(true)
    setError(null)
    try {
      await work()
    } catch (cause) {
      setError(explain(cause))
      forget()
      // The request may have gone through before the answer was lost.
      await onChanged()
    } finally {
      setBusy(false)
    }
  }
  const ask = () =>
    run(async () => {
      setAgreed(false)
      setOffer(await (deps.offer ?? offerDesktop)(hostRef, seconds))
    })
  const accept = (accepted: OrgDesktopOffer) =>
    run(async () => {
      await (deps.accept ?? acceptDesktop)(hostRef, accepted)
      forget()
      await onChanged()
    })

  const expired = offer !== null && offer.expiresAt <= now.getTime()
  return (
    <div className="space-y-3 rounded-md border p-3 text-sm">
      <p className="text-muted-foreground">{t("none")}</p>
      {error ? (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}
      {offer ? (
        <div className="space-y-3" data-testid="org-desktop-offer">
          <ul className="list-disc space-y-1 pl-5">
            <li>{t("terms.lifetime", { minutes: Math.round(offer.lifetimeSeconds / 60) })}</li>
            <li>{t("terms.idle", { minutes: Math.round(offer.idleTimeoutSeconds / 60) })}</li>
            <li>
              {offer.persistenceMode === "encrypted_member_volume"
                ? t("terms.filesKept")
                : t("terms.filesLost")}
            </li>
            <li>{t("terms.internet")}</li>
            <li>{t("terms.privacy")}</li>
            <li>
              {offer.maximumCostCents === 0
                ? t("terms.usage")
                : t("terms.cost", {
                    cost: format.number(offer.maximumCostCents / 100, {
                      style: "currency",
                      currency: offer.currency,
                    }),
                  })}
            </li>
          </ul>
          <div className="flex items-start gap-2">
            <Checkbox
              id="org-desktop-agree"
              className="mt-0.5"
              checked={agreed}
              disabled={busy || expired}
              onCheckedChange={(value) => setAgreed(value === true)}
            />
            <Label htmlFor="org-desktop-agree" className="leading-snug font-normal">
              {t("agree")}
            </Label>
          </div>
          {expired ? <p role="status">{t("expired")}</p> : null}
          <div className="flex flex-wrap gap-2">
            {expired ? (
              <Button size="sm" disabled={busy} onClick={() => void ask()}>
                {t("askAgain")}
              </Button>
            ) : (
              <Button size="sm" disabled={busy || !agreed} onClick={() => void accept(offer)}>
                {busy ? t("creating") : t("create")}
              </Button>
            )}
            <Button size="sm" variant="ghost" disabled={busy} onClick={forget}>
              {t("cancel")}
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <Select value={String(seconds)} onValueChange={(value) => setSeconds(Number(value))}>
            <SelectTrigger className="h-8 w-40" aria-label={t("duration")}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {ORG_DESKTOP_SECONDS.map((option) => (
                <SelectItem key={option} value={String(option)}>
                  {t("minutes", { minutes: option / 60 })}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button size="sm" disabled={busy} onClick={() => void ask()}>
            {busy ? t("asking") : t("ask")}
          </Button>
        </div>
      )}
    </div>
  )
}

function DesktopCard({
  hostRef,
  desktop,
  onChanged,
  deps,
}: {
  hostRef: string
  desktop: OrgDesktop
  onChanged: () => Promise<void>
  deps: MyDesktopPanelDeps
}) {
  const t = useTranslations("devices.orgDesktops.mine")
  const tPhase = useTranslations("devices.orgDesktops.phase")
  const format = useFormatter()
  const explain = useDesktopError()
  const now = useNow({ updateInterval: 5_000 }).getTime()
  // One opening, from the member's click until it is closed: it alone may wake
  // the desktop, and the viewer starts over when it changes.
  const [opening, setOpening] = useState<Pick<NativeFrameStreamDeps, "openSession"> | null>(null)
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const phase = desktopPhase(desktop.state)
  const usable = phase === "running" || phase === "paused"
  const { usage } = desktop
  const clock = (at: number) => format.dateTime(at, { hour: "2-digit", minute: "2-digit" })
  const near = (at: number | null | undefined) =>
    typeof at === "number" && at - now <= ORG_DESKTOP_WARNING_MS

  const open = () => {
    setError(null)
    const openSession = (deps.opener ?? orgDesktopOpener)(desktop, (cause, mode) => {
      const refusal = orgDesktopRefusal(cause)
      // Without one the connection dropped, and the viewer tries again.
      if (!refusal) return
      setError(explain(cause))
      // Being refused control still leaves the screen to look at.
      if (mode === "view" || refusal === "notRunning") setOpening(null)
      void onChanged()
    })
    setOpening({
      openSession: async (...args) => {
        const session = await openSession(...args)
        void onChanged()
        return session
      },
    })
  }
  const end = async () => {
    setConfirming(false)
    setOpening(null)
    setBusy(true)
    setError(null)
    try {
      await (deps.end ?? endDesktop)(hostRef, desktop)
    } catch (cause) {
      setError(explain(cause))
    } finally {
      await onChanged()
      setBusy(false)
    }
  }

  let notice: string | null = null
  if (phase === "paused" && usage?.stopsAtMs) {
    notice = t("pausedUntil", { time: clock(usage.stopsAtMs) })
  } else if (phase === "running" && near(usage?.pausesAtMs)) {
    notice = t("pausesSoon", { time: clock(usage!.pausesAtMs!) })
  } else if (phase === "running" && near(desktop.deadlineMs)) {
    notice = t("endsSoon", { time: clock(desktop.deadlineMs) })
  } else if (phase === "attention") {
    notice = t("attention")
  }

  return (
    <div className="space-y-3 rounded-md border p-3 text-sm" data-testid="org-desktop-card">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant={PHASE_VARIANT[phase]}>{tPhase(phase)}</Badge>
        <span className="min-w-0 flex-1 text-muted-foreground">
          {usable ? t("endsAt", { time: clock(desktop.deadlineMs) }) : null}
        </span>
        {usable && !opening ? (
          <Button size="sm" disabled={busy} onClick={open}>
            {phase === "paused" ? t("resume") : t("open")}
          </Button>
        ) : null}
        {opening ? (
          <Button size="sm" variant="outline" onClick={() => setOpening(null)}>
            {t("close")}
          </Button>
        ) : null}
        {phase !== "ending" ? (
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirming(true)}>
            {busy ? t("ending") : t("end")}
          </Button>
        ) : null}
      </div>

      {usage ? (
        <p className="text-xs text-muted-foreground" data-testid="org-desktop-usage">
          {t("usage", {
            minutes: Math.floor(runningMs(usage, now) / 60_000),
            cpu: format.number(usage.cpuMillis / 1000),
            memory: format.number(usage.memoryMib / 1024, { maximumFractionDigits: 1 }),
          })}
        </p>
      ) : null}

      {notice ? (
        <Alert variant={phase === "attention" ? "destructive" : "default"} role="status">
          <AlertDescription>{notice}</AlertDescription>
        </Alert>
      ) : null}
      {error ? (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}

      {opening ? (
        <NativeDesktopViewer
          host={{ kind: "remote", hostRef }}
          targetId={orgDesktopTarget(desktop.id)}
          deps={opening}
        />
      ) : null}

      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("endTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {desktop.persistenceMode === "encrypted_member_volume"
                ? t("endBodyKept")
                : t("endBodyLost")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("cancel")}</AlertDialogCancel>
            <AlertDialogAction onClick={() => void end()}>{t("end")}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
