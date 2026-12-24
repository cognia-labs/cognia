"use client"

/**
 * Desktops on an organization's Host (ADR-0276): the chapter of its device
 * page where a member asks for and opens their own, and an owner or admin
 * manages everyone's.
 *
 * The two halves are read apart, because they are refused apart: a member may
 * not see the second, and an administrator sets limits before members are
 * offered any desktop. A Host that offers none (the operator's switch is off,
 * or it is too old to know the commands) says so, and shows no control.
 */

import { MonitorIcon } from "lucide-react"
import { useTranslations } from "next-intl"
import { useCallback, useEffect, useRef, useState } from "react"

import { Alert, AlertDescription } from "@/components/ui/alert"
import { managementRefOf } from "@/lib/devices/section-plan"
import type { DeviceRow } from "@/lib/devices/types"
import {
  listMyDesktops,
  orgDesktopRefusal,
  orgDesktops,
  type MyOrgDesktops,
  type OrgDesktopOverview,
} from "@/lib/remote-host/org-desktops"
import { getOrgUsage } from "@/lib/remote-host/org-models"

import { DeviceSection } from "../device-section"
import { MyDesktopPanel, type MyDesktopPanelDeps } from "./my-desktop-panel"
import { desktopPhase, useDesktopError } from "./org-desktop-text"
import { OrgDesktopsAdmin, type OrgDesktopsAdminDeps } from "./org-desktops-admin"

/** While a desktop starts or ends, and while it is only counting down. */
const SOON_MS = 4_000
const LATER_MS = 20_000

export interface OrgDesktopsSectionDeps {
  list?: typeof listMyDesktops
  overview?: typeof orgDesktops
  usage?: typeof getOrgUsage
  mine?: MyDesktopPanelDeps
  admin?: OrgDesktopsAdminDeps
}

type Read<T> = { value: T } | { error: unknown }

interface Loaded {
  mine: Read<MyOrgDesktops>
  admin: Read<OrgDesktopOverview>
}

function settle<T>(work: Promise<T>): Promise<Read<T>> {
  return work.then(
    (value) => ({ value }),
    (error: unknown) => ({ error })
  )
}

/** How soon to look again, or `null` when nothing changes by itself. */
function pace(loaded: Loaded | null): number | null {
  if (!loaded) return null
  const states = [
    ...("value" in loaded.mine ? loaded.mine.value.desktops : []),
    ...("value" in loaded.admin
      ? loaded.admin.value.desktops.filter((entry) => entry.state !== "settled")
      : []),
  ].map((entry) => desktopPhase(entry.state))
  const deleting =
    ("value" in loaded.mine && loaded.mine.value.disk?.deleting) ||
    ("value" in loaded.admin && loaded.admin.value.disks?.some((disk) => disk.deleting))
  if (states.length === 0) return deleting ? LATER_MS : null
  return states.some((phase) => phase === "starting" || phase === "ending") ? SOON_MS : LATER_MS
}

export function OrgDesktopsSection({
  row,
  deps = {},
}: {
  row: DeviceRow
  deps?: OrgDesktopsSectionDeps
}) {
  const hostRef = managementRefOf(row)
  // Another Host is another section: nothing read or typed carries over.
  return hostRef ? (
    <HostDesktops key={hostRef} hostRef={hostRef} host={row.label} deps={deps} />
  ) : null
}

function HostDesktops({
  hostRef,
  host,
  deps,
}: {
  hostRef: string
  host: string
  deps: OrgDesktopsSectionDeps
}) {
  const t = useTranslations("devices.orgDesktops")
  const explain = useDesktopError()
  const list = deps.list ?? listMyDesktops
  const readOverview = deps.overview ?? orgDesktops
  const readUsage = deps.usage ?? getOrgUsage
  const [loaded, setLoaded] = useState<Loaded | null>(null)
  const [names, setNames] = useState<ReadonlyMap<string, string>>(new Map())
  // Only the newest read may land.
  const generation = useRef(0)

  const reload = useCallback(async () => {
    const ticket = ++generation.current
    const [mine, admin] = await Promise.all([settle(list(hostRef)), settle(readOverview(hostRef))])
    if (ticket === generation.current) setLoaded({ mine, admin })
  }, [hostRef, list, readOverview])

  useEffect(() => {
    void reload()
    const reads = generation
    return () => {
      reads.current += 1
    }
  }, [reload])

  const every = pace(loaded)
  useEffect(() => {
    if (every === null) return
    const timer = setInterval(() => {
      if (!document.hidden) void reload()
    }, every)
    return () => clearInterval(timer)
  }, [every, reload])

  const manages = loaded !== null && "value" in loaded.admin
  useEffect(() => {
    if (!manages) return
    let current = true
    // Without it the list shows ids, which is not worth an error.
    readUsage(hostRef).then(
      ({ members }) => {
        if (!current) return
        setNames(
          new Map(members.flatMap((m) => (m.displayName ? [[m.userId, m.displayName]] : [])))
        )
      },
      () => undefined
    )
    return () => {
      current = false
    }
  }, [hostRef, manages, readUsage])

  const mineRefusal = loaded && "error" in loaded.mine ? orgDesktopRefusal(loaded.mine.error) : null
  const adminRefusal =
    loaded && "error" in loaded.admin ? orgDesktopRefusal(loaded.admin.error) : null
  // Expected of a member, and of a Host without desktops. Anything else is
  // worth telling, but once: the member's half already does for a lost Host.
  const adminError =
    loaded &&
    "error" in loaded.admin &&
    "value" in loaded.mine &&
    !["notAdmin", "notPermitted", "notOffered"].includes(adminRefusal ?? "")
      ? explain(loaded.admin.error)
      : null

  return (
    <DeviceSection
      id="org-desktops"
      title={t("title")}
      icon={MonitorIcon}
      description={t("description", { host })}
    >
      <div className="space-y-6" data-testid="org-desktops-section">
        {!loaded ? (
          <p className="text-sm text-muted-foreground">{t("loading", { host })}</p>
        ) : "value" in loaded.mine ? (
          <MyDesktopPanel
            hostRef={hostRef}
            desktops={loaded.mine.value.desktops}
            disk={loaded.mine.value.disk}
            onChanged={reload}
            deps={deps.mine}
          />
        ) : mineRefusal === "notOffered" ? (
          <p className="text-sm text-muted-foreground" data-testid="org-desktops-not-offered">
            {manages ? t("notOfferedYet") : t("notOffered", { host })}
          </p>
        ) : (
          <Alert variant={mineRefusal === "notPermitted" ? "default" : "destructive"}>
            <AlertDescription className="break-words">
              {explain(loaded.mine.error)}
            </AlertDescription>
          </Alert>
        )}

        {loaded && "value" in loaded.admin ? (
          <OrgDesktopsAdmin
            hostRef={hostRef}
            overview={loaded.admin.value}
            names={names}
            onChanged={reload}
            deps={deps.admin}
          />
        ) : null}
        {adminError ? (
          <Alert variant="destructive">
            <AlertDescription className="break-words">{adminError}</AlertDescription>
          </Alert>
        ) : null}
      </div>
    </DeviceSection>
  )
}
