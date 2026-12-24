"use client"

/**
 * What an owner or admin manages about members' desktops (ADR-0276): the room
 * they take on the Host, what they may reach, how isolated they must be,
 * pausing or ending one, and the disks of people who left. There is no way to a screen from here.
 *
 * An allowed site is also a way for the organization's data to leave, and the
 * form says so where the list is edited. The list is saved against the
 * revision it was read at, so two administrators cannot undo each other
 * without seeing it.
 */

import { useFormatter, useNow, useTranslations } from "next-intl"
import { useId, useState } from "react"
import { toast } from "sonner"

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
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Textarea } from "@/components/ui/textarea"
import {
  changeOrgDesktops,
  deleteSealedDisk,
  endDesktop,
  parseDomains,
  pauseDesktopFor,
  runningMs,
  type OrgDesktopEntry,
  type OrgDesktopIsolation,
  type OrgDesktopOverview,
  type OrgDesktopRoom,
} from "@/lib/remote-host/org-desktops"

import { desktopPhase, useDesktopError } from "./org-desktop-text"
import { SealedDisks } from "./sealed-disks"

export interface OrgDesktopsAdminDeps {
  change?: typeof changeOrgDesktops
  pause?: typeof pauseDesktopFor
  end?: typeof endDesktop
  removeDisk?: typeof deleteSealedDisk
}

export function OrgDesktopsAdmin({
  hostRef,
  overview,
  names,
  onChanged,
  deps = {},
}: {
  hostRef: string
  overview: OrgDesktopOverview
  /** Names by user id, as far as the Host could tell them. */
  names: ReadonlyMap<string, string>
  onChanged: () => Promise<void>
  deps?: OrgDesktopsAdminDeps
}) {
  const t = useTranslations("devices.orgDesktops.admin")
  const tPhase = useTranslations("devices.orgDesktops.phase")
  const format = useFormatter()
  const explain = useDesktopError()
  const now = useNow({ updateInterval: 30_000 }).getTime()
  const domainsId = useId()
  const isolationId = useId()
  /** Unsaved text and the revision it was started from. */
  const [draft, setDraft] = useState<{ text: string; revision: number } | null>(null)
  const [confirming, setConfirming] = useState<OrgDesktopEntry | null>(null)
  const [busy, setBusy] = useState<string | null>(null)

  const act = async (key: string, work: () => Promise<unknown>, done: string) => {
    setBusy(key)
    try {
      await work()
      toast.success(done)
    } catch (cause) {
      toast.error(explain(cause))
    } finally {
      // Read again also after a refusal: that is how a newer list shows up.
      await onChanged()
      setBusy(null)
    }
  }

  const saveDomains = () => {
    if (!draft) return
    const { revision, text } = draft
    return act(
      "domains",
      async () => {
        await (deps.change ?? changeOrgDesktops)(hostRef, {
          allowedDomains: { revision, domains: parseDomains(text) },
        })
        setDraft(null)
      },
      t("domains.saved")
    )
  }
  const setIsolation = (requiredIsolation: OrgDesktopIsolation) =>
    act(
      "isolation",
      () => (deps.change ?? changeOrgDesktops)(hostRef, { requiredIsolation }),
      t("isolation.saved")
    )
  const pause = (entry: OrgDesktopEntry) =>
    act(
      entry.id,
      () => (deps.pause ?? pauseDesktopFor)(hostRef, entry),
      t("paused", { name: nameOf(entry) })
    )
  const end = (entry: OrgDesktopEntry) => {
    setConfirming(null)
    return act(
      entry.id,
      () => (deps.end ?? endDesktop)(hostRef, entry),
      t("ended", { name: nameOf(entry) })
    )
  }

  const nameOf = (entry: OrgDesktopEntry) => names.get(entry.ownerId) ?? entry.ownerId
  const memory = (mib: number) => format.number(mib / 1024, { maximumFractionDigits: 1 })
  const cores = (millis: number) => format.number(millis / 1000, { maximumFractionDigits: 1 })
  const room = ({ limit, held }: OrgDesktopRoom, show: (value: number) => string) =>
    limit === null
      ? t("roomOpen", { held: show(held) })
      : t("room", { held: show(held), limit: show(limit) })

  const { capacity, allowedDomains, desktops } = overview
  // The Host keeps one for a member until it confirmed that it is gone.
  const live = desktops.filter((entry) => entry.state !== "settled")
  const running = live.filter((entry) => desktopPhase(entry.state) !== "paused").length
  const text = draft?.text ?? allowedDomains?.domains.join("\n") ?? ""
  // Someone else changed the list while this one was being written.
  const outrun =
    draft !== null && allowedDomains !== null && allowedDomains.revision !== draft.revision
  const enforceable = overview.requiredIsolation === "gvisor" || overview.isolation === "microvm"

  return (
    <div className="space-y-4" data-testid="org-desktops-admin">
      <div className="space-y-2">
        <h3 className="text-xs font-medium text-muted-foreground uppercase">{t("title")}</h3>
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
          <dt className="text-muted-foreground">{t("desktops")}</dt>
          <dd>{t("desktopsValue", { running, limit: overview.limit })}</dd>
          <dt className="text-muted-foreground">{t("size")}</dt>
          <dd>
            {t("sizeValue", {
              cpu: cores(overview.desktopCpuMillis),
              memory: memory(overview.desktopMemoryMib),
            })}
          </dd>
          <dt className="text-muted-foreground">{t("cpu")}</dt>
          <dd>{capacity ? room(capacity.cpuMillis, cores) : t("capacityUnknown")}</dd>
          <dt className="text-muted-foreground">{t("memory")}</dt>
          <dd>
            {capacity
              ? room(capacity.memoryMib, (mib) => t("gib", { value: memory(mib) }))
              : t("capacityUnknown")}
          </dd>
          {capacity && capacity.waiting > 0 ? (
            <>
              <dt className="text-muted-foreground">{t("waiting")}</dt>
              <dd>{format.number(capacity.waiting)}</dd>
            </>
          ) : null}
        </dl>
      </div>

      {live.length > 0 ? (
        <ul className="space-y-1.5" data-testid="org-desktops-list">
          {live.map((entry) => {
            const phase = desktopPhase(entry.state)
            const name = nameOf(entry)
            return (
              <li
                key={`${entry.id}:${entry.generation}`}
                className="flex flex-wrap items-center gap-2 rounded-md border px-2.5 py-2 text-sm"
                data-testid={`org-desktop-${entry.id}`}
              >
                <span className="min-w-0 flex-1">
                  <span className="font-medium break-all">{name}</span>
                  <span className="block text-xs text-muted-foreground">
                    {t("entryUsage", {
                      minutes: Math.floor(runningMs(entry.usage, now) / 60_000),
                      time: format.dateTime(entry.deadlineMs, {
                        hour: "2-digit",
                        minute: "2-digit",
                      }),
                    })}
                  </span>
                </span>
                <Badge variant={phase === "attention" ? "destructive" : "outline"}>
                  {tPhase(phase)}
                </Badge>
                {phase === "running" ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy !== null}
                    aria-label={t("pauseAria", { name })}
                    onClick={() => void pause(entry)}
                  >
                    {t("pause")}
                  </Button>
                ) : null}
                {phase !== "ending" ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy !== null}
                    aria-label={t("endAria", { name })}
                    onClick={() => setConfirming(entry)}
                  >
                    {t("end")}
                  </Button>
                ) : null}
              </li>
            )
          })}
        </ul>
      ) : (
        <p className="text-sm text-muted-foreground">{t("empty")}</p>
      )}
      <p className="text-xs text-muted-foreground">{t("privacy")}</p>

      {overview.disks === undefined ? null : (
        <SealedDisks
          hostRef={hostRef}
          disks={overview.disks}
          names={names}
          onChanged={onChanged}
          remove={deps.removeDisk}
        />
      )}

      <div className="space-y-1.5">
        <Label htmlFor={domainsId}>{t("domains.title")}</Label>
        {allowedDomains ? (
          <>
            <Alert>
              <AlertDescription>{t("domains.warning")}</AlertDescription>
            </Alert>
            <Textarea
              id={domainsId}
              rows={4}
              className="font-mono text-xs"
              placeholder={t("domains.placeholder")}
              value={text}
              disabled={busy === "domains"}
              onChange={(event) =>
                setDraft({
                  text: event.target.value,
                  revision: draft?.revision ?? allowedDomains.revision,
                })
              }
            />
            <p className="text-xs text-muted-foreground">{t("domains.hint")}</p>
            {outrun ? (
              <p role="alert" className="text-xs text-destructive">
                {t("domains.outrun")}
              </p>
            ) : null}
            <div className="flex gap-2">
              <Button
                size="sm"
                disabled={
                  busy !== null ||
                  outrun ||
                  draft === null ||
                  parseDomains(text).join() === allowedDomains.domains.join()
                }
                onClick={() => void saveDomains()}
              >
                {busy === "domains" ? t("saving") : t("domains.save")}
              </Button>
              {draft ? (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy !== null}
                  onClick={() => setDraft(null)}
                >
                  {t("domains.discard")}
                </Button>
              ) : null}
            </div>
          </>
        ) : (
          <p className="text-sm text-muted-foreground">{t("domains.unavailable")}</p>
        )}
      </div>

      <div className="space-y-1.5">
        <Label htmlFor={isolationId}>{t("isolation.title")}</Label>
        <Select
          value={overview.requiredIsolation}
          disabled={busy !== null}
          onValueChange={(value) => void setIsolation(value as OrgDesktopIsolation)}
        >
          <SelectTrigger id={isolationId} className="h-8 w-56">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="gvisor">{t("isolation.gvisor")}</SelectItem>
            <SelectItem value="microvm">{t("isolation.microvm")}</SelectItem>
          </SelectContent>
        </Select>
        <p className="text-xs text-muted-foreground">{t("isolation.hint")}</p>
        {enforceable ? null : (
          <Alert variant="destructive" role="status">
            <AlertDescription>{t("isolation.unavailable")}</AlertDescription>
          </Alert>
        )}
      </div>

      <AlertDialog open={confirming !== null} onOpenChange={(open) => !open && setConfirming(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("endTitle", { name: confirming ? nameOf(confirming) : "" })}
            </AlertDialogTitle>
            <AlertDialogDescription>{t("endBody")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("cancel")}</AlertDialogCancel>
            <AlertDialogAction onClick={() => confirming && void end(confirming)}>
              {t("end")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
