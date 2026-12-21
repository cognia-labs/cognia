"use client"

// Left nav for the /plugins 3-pane shell. Mounted as
// `<FeaturePageShell leftPane={{ content: <PluginNavSidebar /> }} />` so it
// inherits the resize handle + mobile Sheet treatment from the feature
// shell.
//
// The rail's first job is which section you are in (Library / Discover /
// Agent packages / Governance / Devtools). Status-like pickers that switch
// the *view inside* a section — Library's All / Enabled / Updates segments,
// Governance's aggregate views — stay in `PluginSectionToolbar` in the page
// header's second tier.
//
// The one thing below the sections is Library's capability facets, under
// their own heading and only while Library is the section. They used to be a
// second fixed-width rail beside this one, so a desktop window spent two
// columns of chrome before the list. A facet list is a natural rail citizen
// (a long vertical list of short labels); what keeps it from blurring with
// navigation is the heading and the fact that it disappears with the section.
//
// Click handlers route through the plugins store — no prop drilling.
//
// Two gates, treated differently on purpose (see `visiblePluginSections`).
// `devtools` is an opt-in developer switch and is absent when it is off.
// `agent-packages` is a capability gap, so it stays rendered and disabled
// with the reason attached: a blank rail cannot tell "does not exist" apart
// from "needs the desktop app".
//
// The rail also carries the Library badges. "3 updates waiting" and "1 plugin
// failed" used to require entering the section to discover.
//
// Devtools is not a row in the workspace list. It is the one developer entry,
// pinned to the rail's foot together with the Cognia CLI status (dot + version)
// that used to be a separate chip in the Library toolbar. Two doors into the
// same developer surface — a rail row and a toolbar chip — read as two
// different things; one pinned entry says "the developer corner is here".

import { NOOP_SUBSCRIBE as NEVER_CHANGES } from "@/hooks/ui/use-is-client"
import { useSyncExternalStore } from "react"
import { useTranslations } from "next-intl"
import { useDevtoolsGate, usePlugins, type PluginsView } from "@/hooks/plugins"
import { useCogniaCliStatus } from "@/hooks/plugins/use-cognia-cli-status"
import { usePluginsStore, type PluginNavSection } from "@/stores/plugins"
import { isTauri } from "@/lib/tauri"
import { cn } from "@/lib/utils"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { isFootNavEntry, visiblePluginSections, type PluginNavEntry } from "./plugin-nav-config"
import { PluginCategorySidebar } from "./plugin-category-sidebar"
import { useVisiblePluginSection } from "./plugin-visible-section"

/**
 * Which shell we are in, read SSR-safely.
 *
 * This app is a static export, so the server render happens at build time where
 * `isTauri()` is always false. `useSyncExternalStore`'s third argument is the
 * server snapshot, which is exactly this distinction — and unlike an effect it
 * does not cause a cascading render on mount. The shell never changes while the
 * page is open, so `subscribe` has nothing to listen for.
 */
const useDesktopShell = () =>
  useSyncExternalStore(
    NEVER_CHANGES,
    () => isTauri(),
    () => false
  )

export function PluginNavSidebar() {
  const t = useTranslations("plugins.sections")
  const tFacets = useTranslations("plugins.categorySidebar")
  const activeSection = usePluginsStore((s) => s.activeSection)
  const visibleSection = useVisiblePluginSection(activeSection)
  const setActiveSection = usePluginsStore((s) => s.setActiveSection)
  const devtoolsEnabled = useDevtoolsGate()
  const { totals } = usePlugins()

  const isDesktop = useDesktopShell()

  const visibleSections = visiblePluginSections({ devtoolsEnabled, isDesktop })
  const topSections = visibleSections.filter((entry) => !isFootNavEntry(entry))
  const footSection = visibleSections.find((entry) => isFootNavEntry(entry))

  return (
    <nav aria-label={t("navAria")} className="flex h-full min-h-0 flex-col">
      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        <ul className="space-y-0.5">
          {topSections.map(({ section, labelKey, icon: Icon, disabled }) => {
            const active = visibleSection === section
            return (
              <li key={section}>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => setActiveSection(section)}
                  disabled={disabled}
                  title={disabled ? t("desktopOnlyHint") : undefined}
                  aria-current={active ? "page" : undefined}
                  className={cn(
                    "w-full justify-start gap-2 px-2 font-normal pointer-coarse:h-10",
                    active
                      ? "bg-accent text-accent-foreground font-medium"
                      : "text-muted-foreground"
                  )}
                  data-testid={`plugin-nav-${section}`}
                  data-disabled-reason={disabled ? "desktop" : undefined}
                >
                  <Icon className="size-4 shrink-0" />
                  <span className="truncate">{t(labelKey)}</span>
                  {disabled ? (
                    <span className="ml-auto shrink-0 text-[10px] text-muted-foreground">
                      {t("desktopOnly")}
                    </span>
                  ) : (
                    <NavBadges section={section} totals={totals} />
                  )}
                </Button>
              </li>
            )
          })}
        </ul>
        {visibleSection === "library" ? (
          <section
            className="mt-5"
            aria-labelledby="plugin-nav-facets-heading"
            data-testid="plugin-nav-capability-facets"
          >
            <h2
              id="plugin-nav-facets-heading"
              className="px-2 pb-1.5 text-[11px] font-medium text-muted-foreground"
            >
              {tFacets("heading")}
            </h2>
            <PluginCategorySidebar variant="rail" />
          </section>
        ) : null}
      </div>
      {footSection ? (
        <div className="shrink-0 border-t border-border-subtle p-2">
          <PluginNavFootEntry
            entry={footSection}
            active={visibleSection === footSection.section}
            onSelect={() => setActiveSection(footSection.section)}
          />
        </div>
      ) : null}
    </nav>
  )
}

/**
 * The pinned developer entry: the section's label over the Cognia CLI's state.
 *
 * The dot keeps the old toolbar chip's three tones (green: CLI found and the
 * dev bridge listening; amber: CLI found, bridge offline; grey: not found).
 * Off the desktop shell the CLI cannot run at all, so the second line says so
 * instead of probing.
 */
function PluginNavFootEntry({
  entry,
  active,
  onSelect,
}: {
  entry: PluginNavEntry
  active: boolean
  onSelect: () => void
}) {
  const t = useTranslations("plugins.sections")
  const tCli = useTranslations("plugins.cliStatus")
  const cli = useCogniaCliStatus()
  const Icon = entry.icon

  const tone: CliTone = !cli.supported
    ? "unsupported"
    : cli.loading
      ? "probing"
      : !cli.installed
        ? "missing"
        : cli.bridge?.running
          ? "ready"
          : "degraded"

  const detail =
    tone === "unsupported"
      ? tCli("footDesktopOnly")
      : tone === "probing"
        ? tCli("probing")
        : tone === "missing"
          ? tCli("footMissing")
          : tone === "degraded"
            ? tCli("footBridgeDown", { version: cli.version ?? tCli("installedUnknownVersion") })
            : (cli.version ?? tCli("installedUnknownVersion"))

  const toneLabel =
    tone === "ready"
      ? tCli("chipReady")
      : tone === "degraded"
        ? tCli("chipBridgeDown")
        : tone === "missing"
          ? tCli("chipMissing")
          : detail

  return (
    <Button
      type="button"
      variant="ghost"
      onClick={onSelect}
      aria-current={active ? "page" : undefined}
      aria-label={t("footEntryAria", { section: t(entry.labelKey), status: toneLabel })}
      className={cn(
        "h-auto w-full justify-start gap-2.5 rounded-lg px-2 py-2 text-left font-normal",
        active ? "bg-accent text-accent-foreground" : "bg-muted/60 hover:bg-accent"
      )}
      data-testid={`plugin-nav-${entry.section}`}
      data-cli-tone={tone}
    >
      <span
        className={cn("size-2 shrink-0 rounded-full", CLI_DOT_CLASS[tone])}
        aria-hidden="true"
      />
      <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      <span className="flex min-w-0 flex-col leading-tight">
        <span className={cn("truncate text-sm", active && "font-medium")}>{t(entry.labelKey)}</span>
        <span
          className="truncate font-mono text-[11px] text-muted-foreground"
          data-testid="plugin-nav-cli-status"
        >
          {tCli("footLine", { detail })}
        </span>
      </span>
    </Button>
  )
}

type CliTone = "ready" | "degraded" | "missing" | "probing" | "unsupported"

const CLI_DOT_CLASS: Record<CliTone, string> = {
  ready: "bg-emerald-500",
  degraded: "bg-amber-500",
  missing: "bg-muted-foreground/40",
  probing: "bg-muted-foreground/40 motion-safe:animate-pulse",
  unsupported: "bg-muted-foreground/25",
}

/**
 * Library carries the two counts a user needs before deciding to open it:
 * how many plugins have an update waiting, and how many failed. Zero-count
 * badges are dropped for the same reason `visibleSegments` drops zero-count
 * segments: a number that is always 0 is chrome, not information.
 */
function NavBadges({
  section,
  totals,
}: {
  section: PluginNavSection
  totals: PluginsView["totals"]
}) {
  if (section !== "library") return null
  const updates = totals.updateAvailable
  const errored = totals.errored
  if (updates === 0 && errored === 0) return null
  return (
    <span className="ml-auto flex shrink-0 items-center gap-1">
      {updates > 0 && (
        <Badge variant="secondary" className="h-4 px-1 text-[10px] tabular-nums">
          {updates}
        </Badge>
      )}
      {errored > 0 && (
        <Badge variant="destructive" className="h-4 px-1 text-[10px] tabular-nums">
          {errored}
        </Badge>
      )}
    </span>
  )
}
