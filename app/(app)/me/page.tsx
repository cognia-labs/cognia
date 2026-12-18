"use client"

/**
 * "Me" tab — iOS Settings-style layout with search, favorites, and adaptive
 * columns.
 *
 * iOS Settings layout:
 *   ┌─ Header (sticky)                                  ─┐
 *   │  Me                                [ConnectionBadge]│
 *   ├─ Search (filters the grouped rows)                 ┤
 *   ├─ AccountCard  (live identity + 5h/7d usage)        ┤
 *   ├─ TodayStatsCard  (sessions · drafts · backup · storage)┤
 *   ├─ QuickActionGrid (theme · lang · CU · scan)        ┤
 *   ├─ TransportTierIndicator (how we reach the desktop) ┤
 *   ├─ NotificationPermissionCta (auto-hides when granted)┤
 *   ├─ MeSection: Pinned (pinned rows, when any)         ┤
 *   ├─ MeSection × 6 (account / appearance / connection / ┤
 *   │                 automation / data / about)          │
 *   └─ SignOutButton ("Disconnect {Host}", biometric-gated)┘
 *
 * The grouped rows are data-driven from `me-entries.ts` so the same list
 * powers rendering, search (`matchMeEntry`) and pin/favorite
 * (`usePinnedMeRows`). Long-press any row to toggle its pin. Conditional /
 * dynamic rows (Pair, Devices' short id, Sync's last-synced stamp, the
 * Version row) stay inline. On tablets / landscape the content clamps to a
 * centered max width and the sections flow into two columns.
 */

import { useEffect, useMemo, useRef, useState } from "react"
import { useRouter } from "next/navigation"
import { useTranslations } from "next-intl"
import { motion, useReducedMotion } from "motion/react"
import { ScanIcon } from "lucide-react"

import { STAGGER_CHILD, STAGGER_CONTAINER } from "@/lib/ui/motion"
import { cn } from "@/lib/utils"
import { AccountCard } from "@/components/mobile/me/account-card"
import { BackupReminderBanner } from "@/components/mobile/me/backup-reminder-banner"
import { MeRow } from "@/components/mobile/me/me-row"
import { useProjectStore } from "@/stores/project/project-store"
import { MeSection } from "@/components/mobile/me/me-section"
import { QuickActionGrid } from "@/components/mobile/me/quick-action-grid"
import { SignOutButton } from "@/components/mobile/me/sign-out-button"
import { TodayStatsCard } from "@/components/mobile/me/today-stats-card"
import { TransportTierIndicator } from "@/components/mobile/me/transport-tier-indicator"
import { MobileTabCustomizer } from "@/components/mobile/shell/mobile-tab-customizer"
import { VersionRow } from "@/components/mobile/me/version-row"
import { ConnectionStateBadge } from "@/components/mobile/connection-state-badge"
import { DiscoverSearch } from "@/components/mobile/discover/discover-search"
import { NotificationPermissionCta } from "@/components/mobile/notifications/notification-permission-cta"
import { LongPress } from "@/components/interactions/long-press"
import {
  ME_ENTRIES,
  ME_SECTION_ORDER,
  ME_SECTION_TITLE_KEY,
  isMeEntryOffered,
  matchMeEntry,
  type MeEntry,
} from "@/components/mobile/me/me-entries"
import { usePinnedMeRows } from "@/components/mobile/me/use-pinned-me-rows"
import { useCompanionConfig } from "@/hooks/companion/use-companion-config"
import { useCompactLayout } from "@/hooks/ui/use-compact-layout"
import { usePlatform } from "@/hooks/use-platform"
import { useRuntimeSnapshot } from "@/hooks/use-runtime-snapshot"
import { Button } from "@/components/ui/button"
import { formatCompanionRelativeTime } from "@/lib/companion/format-relative-time"
import { snapshotSyncStates } from "@/lib/sync/companion-sync"
import { trackEvent } from "@/lib/telemetry/events/track-event"
import { bucketTelemetryCount } from "@/lib/telemetry/settings-metrics"

export default function MePage() {
  const t = useTranslations("mobile.me")
  const tConn = useTranslations("mobile.connectionState")
  // `/me` is the phone-shaped settings hub. It used to be gated on the
  // Capacitor runtime, which meant a 375px browser was redirected away from
  // the only settings surface that fits it, into the desktop shell it cannot
  // render. Width is the right question here.
  const compact = useCompactLayout()
  const router = useRouter()
  const [mounted, setMounted] = useState(false)
  const [scrolled, setScrolled] = useState(false)
  const [query, setQuery] = useState("")
  const reduceMotion = useReducedMotion()
  const [lastSyncedLabel, setLastSyncedLabel] = useState<string | undefined>(undefined)
  const { paired, shortDeviceId } = useCompanionConfig()
  const { pinnedIds, togglePin } = usePinnedMeRows()
  const platform = usePlatform()
  const runtimeSnapshot = useRuntimeSnapshot()
  const activeWorkspaceName = useProjectStore((state) => {
    const id = state.activeProjectId
    return id ? (state.projects.find((p) => p.id === id)?.name ?? null) : null
  })

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setMounted(true)
  }, [])

  useEffect(() => {
    if (!mounted) return
    if (compact) return
    router.replace("/settings?section=account")
  }, [compact, mounted, router])

  useEffect(() => {
    if (!mounted || !compact) return
    const states = snapshotSyncStates()
    const max = Object.values(states).reduce((acc, s) => Math.max(acc, s.lastSyncAt ?? 0), 0)
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setLastSyncedLabel(max > 0 ? formatCompanionRelativeTime(max, tConn) : undefined)
  }, [compact, mounted, tConn])

  // Rows a paired host must advertise (the pet console) come and go with its
  // manifest. Filtered once here so search and a stale pin cannot resurface a
  // row the grouped list hides.
  const entries = useMemo(
    () => ME_ENTRIES.filter((e) => isMeEntryOffered(e, platform, runtimeSnapshot)),
    [platform, runtimeSnapshot]
  )
  const filtered = useMemo(
    () => (query.trim() ? entries.filter((e) => matchMeEntry(e, query, t)) : []),
    [entries, query, t]
  )

  // Measure `/me` search zero-results, latency, and abandonment without ever
  // recording raw query text (audit F07).
  const meSearchStartedAtRef = useRef<number | null>(null)
  const meSearchSelectedRef = useRef(false)
  const meSearchLastCountRef = useRef(0)
  useEffect(() => {
    const trimmed = query.trim()
    if (!trimmed) {
      if (meSearchStartedAtRef.current !== null && !meSearchSelectedRef.current) {
        void trackEvent("settings.search.abandoned", {
          surface: "mobile_me",
          hadHits: meSearchLastCountRef.current > 0,
          durationMs: Math.max(0, Date.now() - meSearchStartedAtRef.current),
        })
      }
      meSearchStartedAtRef.current = null
      meSearchSelectedRef.current = false
      meSearchLastCountRef.current = 0
      return
    }
    if (meSearchStartedAtRef.current === null) {
      meSearchStartedAtRef.current = Date.now()
    }
    // Editing the query starts a fresh search intent even after an earlier pick.
    meSearchSelectedRef.current = false
    meSearchLastCountRef.current = filtered.length
    const timer = setTimeout(() => {
      const startedAt = meSearchStartedAtRef.current ?? Date.now()
      void trackEvent("settings.search.completed", {
        surface: "mobile_me",
        hitBucket: bucketTelemetryCount(filtered.length),
        durationMs: Math.max(0, Date.now() - startedAt),
      })
    }, 300)
    return () => clearTimeout(timer)
  }, [query, filtered.length])

  useEffect(
    () => () => {
      if (meSearchStartedAtRef.current !== null && !meSearchSelectedRef.current) {
        void trackEvent("settings.search.abandoned", {
          surface: "mobile_me",
          hadHits: meSearchLastCountRef.current > 0,
          durationMs: Math.max(0, Date.now() - meSearchStartedAtRef.current),
        })
      }
    },
    []
  )
  const pinnedEntries = useMemo(
    () => entries.filter((e) => pinnedIds.includes(e.id)),
    [entries, pinnedIds]
  )

  if (!mounted || !compact) return null

  /** Right-aligned dynamic value for certain rows. */
  const rowValue = (entry: MeEntry): string | undefined => {
    if (entry.id === "devices") return paired && shortDeviceId ? shortDeviceId : undefined
    if (entry.id === "sync") return lastSyncedLabel
    // Which workspace this phone is pointed at. The switcher itself lives in
    // the chat shell's nav sheet, which only the chat route mounts, so outside
    // that route there was nothing on screen naming the active workspace at
    // all. The palette can change it from anywhere; this is what says what it
    // currently is.
    if (entry.id === "workspace" && paired) return activeWorkspaceName ?? undefined
    // ADR-0056 D2 — agent-class pages are dead UI without a paired desktop;
    // annotate the row so the user knows before tapping into the placeholder.
    if (entry.pairedOnly && !paired) return t("requiresDesktop")
    return undefined
  }

  const renderEntry = (entry: MeEntry, opts?: { favorite?: boolean }) => {
    const testid = opts?.favorite ? `me-row-fav-${entry.id}` : `me-row-${entry.id}`
    return (
      <LongPress key={testid} onLongPress={() => void togglePin(entry.id)} className="block">
        <div
          onClick={() => {
            if (query.trim()) meSearchSelectedRef.current = true
          }}
        >
          <MeRow
            icon={entry.icon}
            spotIcon={entry.spotIcon}
            label={t(entry.labelKey)}
            href={entry.href}
            value={rowValue(entry)}
            testid={testid}
          />
        </div>
      </LongPress>
    )
  }

  const jumpToSection = (section: string) => {
    const target = document.getElementById(`me-section-${section}`)
    target?.scrollIntoView?.({
      behavior: reduceMotion ? "auto" : "smooth",
      block: "start",
    })
  }

  return (
    <main
      className="flex h-full min-h-0 flex-1 flex-col overflow-y-auto bg-background safe-area-pt"
      // Every sub-page under this route gets the marker from `SubPageShell`,
      // whose root is this exact class string. The index was written from it
      // and lost the one attribute, so the wallpaper stopped at the door of
      // the settings home.
      data-bg-target="chat"
      data-testid="me-page"
      onScroll={(e) => setScrolled(e.currentTarget.scrollTop > 0)}
    >
      <header
        className={cn(
          "sticky top-0 z-10 border-b bg-background/95 px-4 py-3 backdrop-blur-md transition-shadow",
          scrolled && "shadow-sm"
        )}
        data-scrolled={scrolled}
      >
        <div className="mx-auto flex w-full max-w-2xl items-center gap-2 lg:max-w-4xl">
          <h1 className="flex-1 text-2xl font-semibold tracking-tight">{t("title")}</h1>
          <ConnectionStateBadge />
        </div>
      </header>

      {/* Widen on large tablets/landscape so the lg 3-column grid below has
          room to breathe; phones keep the original max-w-2xl clamp. */}
      <div className="mx-auto flex w-full max-w-2xl flex-col gap-4 px-4 pb-8 pt-3 lg:max-w-4xl">
        <DiscoverSearch
          value={query}
          onChange={setQuery}
          placeholder={t("search")}
          ariaLabel={t("searchAria")}
          testid="me-search"
        />

        {query.trim() ? (
          filtered.length > 0 ? (
            <MeSection
              title={t("searchResultsCount", { count: filtered.length })}
              withSeparators
              testid="me-search-results"
            >
              {filtered.map((entry) => renderEntry(entry))}
            </MeSection>
          ) : (
            <div
              className="flex flex-col items-center gap-3 px-1 py-10 text-center"
              data-testid="me-search-empty"
            >
              <p className="text-sm text-muted-foreground">{t("searchEmpty")}</p>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => setQuery("")}
                data-testid="me-search-empty-clear"
              >
                {t("searchClear")}
              </Button>
            </div>
          )
        ) : (
          <>
            <nav
              aria-label={t("sectionJumpAria")}
              data-testid="me-section-jump"
              className="-mx-4 flex gap-1.5 overflow-x-auto px-4 pb-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
            >
              {ME_SECTION_ORDER.map((section) => (
                <button
                  key={section}
                  type="button"
                  onClick={() => jumpToSection(section)}
                  data-testid={`me-jump-${section}`}
                  className="shrink-0 rounded-pill border border-border/70 bg-card px-3 py-1.5 text-xs font-medium text-muted-foreground transition-colors active:bg-muted/70 hover:text-foreground"
                >
                  {t(ME_SECTION_TITLE_KEY[section])}
                </button>
              ))}
            </nav>

            <motion.section
              className="flex flex-col gap-3"
              initial={reduceMotion ? false : "initial"}
              animate="animate"
              variants={STAGGER_CONTAINER}
            >
              <motion.div variants={STAGGER_CHILD}>
                <AccountCard />
              </motion.div>
              <motion.div variants={STAGGER_CHILD}>
                <BackupReminderBanner />
              </motion.div>
              <motion.div variants={STAGGER_CHILD}>
                <TodayStatsCard />
              </motion.div>
              <motion.div variants={STAGGER_CHILD}>
                <QuickActionGrid />
              </motion.div>
              <motion.div variants={STAGGER_CHILD}>
                <TransportTierIndicator />
              </motion.div>
              <motion.div variants={STAGGER_CHILD}>
                <NotificationPermissionCta />
              </motion.div>
            </motion.section>

            {pinnedEntries.length > 0 ? (
              <MeSection title={t("sectionFavorites")} withSeparators testid="me-section-favorites">
                {pinnedEntries.map((entry) => renderEntry(entry, { favorite: true }))}
              </MeSection>
            ) : null}

            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {ME_SECTION_ORDER.map((section) => (
                <MeSection
                  key={section}
                  id={`me-section-${section}`}
                  title={t(ME_SECTION_TITLE_KEY[section])}
                  withSeparators
                  testid={`me-section-${section}`}
                >
                  {section === "about" ? <VersionRow /> : null}
                  {entries.filter((e) => e.section === section).map((entry) => renderEntry(entry))}
                  {section === "appearance" ? <MobileTabCustomizer /> : null}
                  {section === "account" && !paired ? (
                    <MeRow
                      icon={ScanIcon}
                      label={t("actionPair")}
                      href="/pair"
                      testid="me-row-pair"
                    />
                  ) : null}
                </MeSection>
              ))}
            </div>

            <SignOutButton className="mt-2" />
          </>
        )}
      </div>
    </main>
  )
}
