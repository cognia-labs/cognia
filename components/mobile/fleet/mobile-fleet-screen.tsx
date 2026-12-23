"use client"

/**
 * Mobile Agent-Fleet screen — mirrors the desktop island's triage read for a
 * phone / companion-connected browser. Pulls the snapshot through
 * `useFleetSnapshot` (transport-backed off Tauri), sorts it with the shared
 * `sortForIsland`, and renders theme-aware `<MobileFleetRow>`s. A parked
 * permission can be answered remotely; view is fully reliable, remote approve
 * is best-effort (bounded by the desktop's answer window).
 *
 * That snapshot holds the agents the computer monitors, while Glance counts
 * every task it has. Opened from a Glance count, the page therefore also lists
 * the tasks other pages answer, so "3 waiting" there is three here
 * (`lib/glance/fleet-page.ts`).
 */

import { useTranslations } from "next-intl"

import { MobileFleetElsewhereRow } from "./mobile-fleet-elsewhere-row"
import { MobileFleetRow } from "./mobile-fleet-row"
import { LinkedRow } from "@/components/mobile/linked-row"
import { useFleetSnapshot } from "@/hooks/fleet/use-fleet-snapshot"
import { usePairedFleetSlice } from "@/hooks/glance/use-paired-fleet-slice"
import { sortForIsland } from "@/lib/fleet/format"
import {
  FLEET_PAGE_FILTERS,
  fleetPageView,
  fleetSessionRowIds,
  isFleetPageFilter,
} from "@/lib/glance/fleet-page"
import type { GlanceFleetFilter } from "@/lib/glance/requests"
import { Badge } from "@/components/ui/badge"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"

export interface MobileFleetScreenProps {
  /** Show only the tasks in this state. */
  filter?: GlanceFleetFilter
  onFilter?: (filter: GlanceFleetFilter | undefined) => void
  /** The Glance row a link opened, brought into view and marked. */
  linkedRowId?: string
}

// The stock pressed fill is one shade off the resting one: too close to tell
// which filter is on.
const FILTER_CHIP =
  "gap-1.5 px-2.5 text-xs pointer-coarse:h-10 data-[state=on]:bg-primary data-[state=on]:text-primary-foreground"

export function MobileFleetScreen({ filter, onFilter, linkedRowId }: MobileFleetScreenProps) {
  const t = useTranslations("mobile.fleet")
  const tGlance = useTranslations("glance.modules.fleet")
  const { snapshot, source } = useFleetSnapshot()
  const { slice, pending, stale } = usePairedFleetSlice()

  if (source === "none") {
    return (
      <p className="p-4 text-xs text-muted-foreground" data-testid="mobile-fleet-connect">
        {t("connectFirst")}
      </p>
    )
  }

  const view = fleetPageView({
    sessions: sortForIsland(snapshot.sessions),
    slice,
    filter,
    rowId: linkedRowId,
  })
  const { sessions, elsewhere, unlisted, counts } = view
  const hosts = snapshot.hosts ?? []
  const grouped = [
    ...hosts.map((host) => ({
      key: host.hostRef,
      label: host.hostRef,
      host,
      sessions: sessions.filter((session) => session.hostRef === host.hostRef),
    })),
    {
      key: "local",
      label: t("localHost"),
      host: undefined,
      sessions: sessions.filter(
        (session) => !session.hostRef || !hosts.some((host) => host.hostRef === session.hostRef)
      ),
    },
    // Under a filter an empty host says nothing about the host.
  ].filter((group) => (group.host && !filter) || group.sessions.length > 0)

  const nothingListed = grouped.length === 0 && elsewhere.length === 0
  const hasTasks = snapshot.sessions.length > 0 || (slice?.total ?? 0) > 0
  const loaded = snapshot.generatedAt > 0 && !pending
  const rowGone = linkedRowId !== undefined && !filter && loaded && !stale && !view.hasLinkedRow

  return (
    <div className="flex h-full flex-col" data-testid="mobile-fleet-screen">
      <header className="safe-area-pt flex items-center justify-between border-b px-3 py-2">
        <h1 className="text-sm font-semibold">{t("title")}</h1>
        {snapshot.sessions.length > 0 ? (
          <span className="text-[11px] text-muted-foreground" data-testid="mobile-fleet-summary">
            {t("summary", { total: snapshot.sessions.length })}
          </span>
        ) : null}
      </header>

      {hasTasks || filter ? (
        <div className="shrink-0 overflow-x-auto border-b px-3 py-1.5">
          <ToggleGroup
            type="single"
            value={filter ?? "all"}
            onValueChange={(value) => {
              if (value) onFilter?.(isFleetPageFilter(value) ? value : undefined)
            }}
            variant="outline"
            size="sm"
            spacing={1}
            aria-label={t("filter.aria")}
            className="w-max"
          >
            <ToggleGroupItem
              value="all"
              className={FILTER_CHIP}
              data-testid="mobile-fleet-filter-all"
            >
              {t("filter.all")}
            </ToggleGroupItem>
            {FLEET_PAGE_FILTERS.map((state) => (
              <ToggleGroupItem
                key={state}
                value={state}
                className={FILTER_CHIP}
                data-testid={`mobile-fleet-filter-${state}`}
              >
                {tGlance(`stat.${state}`)}
                <span className="tabular-nums">{counts[state]}</span>
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </div>
      ) : null}

      <div className="min-h-0 flex-1 overflow-y-auto">
        {rowGone ? (
          <p
            role="status"
            className="mx-3 mt-3 rounded-md bg-muted px-3 py-2 text-xs text-muted-foreground"
            data-testid="mobile-fleet-row-gone"
          >
            {t("rowGone")}
          </p>
        ) : null}
        {nothingListed ? (
          unlisted > 0 ? null : (
            <p className="p-4 text-xs text-muted-foreground" data-testid="mobile-fleet-empty">
              {pending ? tGlance("loading") : filter ? t("filter.empty") : t("empty")}
            </p>
          )
        ) : (
          <div className="space-y-4 p-3" data-testid="mobile-fleet-list">
            {grouped.map((group) => (
              <section key={group.key} className="space-y-2" data-testid={`fleet-host-${group.key}`}>
                <div className="flex flex-wrap items-center gap-2 px-1">
                  <h2 className="min-w-0 flex-1 truncate text-xs font-semibold">{group.label}</h2>
                  {group.host ? (
                    <>
                      <Badge variant={group.host.online ? "secondary" : "outline"}>
                        {group.host.online ? t("hostOnline") : t("hostOffline")}
                      </Badge>
                      <span className="text-[11px] text-muted-foreground">
                        {t("hostCapacity", {
                          used: group.host.usedSlots ?? 0,
                          total: group.host.maxActiveTurns,
                        })}
                      </span>
                      <Badge
                        variant={group.host.workspaceBindingReady ? "outline" : "destructive"}
                      >
                        {group.host.workspaceBindingReady
                          ? t("workspaceReady")
                          : t("workspaceMissing")}
                      </Badge>
                    </>
                  ) : null}
                </div>
                {group.sessions.length === 0 ? (
                  <p className="rounded-md border p-3 text-xs text-muted-foreground">
                    {t("hostEmpty")}
                  </p>
                ) : (
                  group.sessions.map((session) => (
                    <LinkedRow
                      key={`${session.agent}:${session.sessionId}`}
                      linked={
                        linkedRowId !== undefined &&
                        fleetSessionRowIds(session).includes(linkedRowId)
                      }
                    >
                      <MobileFleetRow session={session} />
                    </LinkedRow>
                  ))
                )}
              </section>
            ))}
            {elsewhere.length > 0 ? (
              <section className="space-y-2" data-testid="mobile-fleet-elsewhere">
                <h2 className="px-1 text-xs font-semibold">{t("elsewhere.title")}</h2>
                {stale ? (
                  <p className="px-1 text-xs text-muted-foreground">{t("elsewhere.stale")}</p>
                ) : null}
                <div className="divide-y rounded-xl border bg-card">
                  {elsewhere.map((row) => (
                    <LinkedRow key={row.id} linked={row.id === linkedRowId}>
                      <MobileFleetElsewhereRow row={row} />
                    </LinkedRow>
                  ))}
                </div>
              </section>
            ) : null}
          </div>
        )}
        {unlisted > 0 ? (
          <p className="px-4 py-3 text-xs text-muted-foreground" data-testid="mobile-fleet-unlisted">
            {t("unlisted", { count: unlisted })}
          </p>
        ) : null}
      </div>
    </div>
  )
}

export default MobileFleetScreen
