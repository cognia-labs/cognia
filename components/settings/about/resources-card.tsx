"use client"

import { useTranslations } from "next-intl"
import {
  ActivityIcon,
  BookOpenIcon,
  BugIcon,
  ExternalLinkIcon,
  GitBranchIcon,
  MessagesSquareIcon,
  TagsIcon,
  type LucideIcon,
} from "lucide-react"

import { Badge } from "@/components/ui/badge"
import {
  COMMUNITY_URL,
  DOCS_URL,
  GITHUB_URL,
  RELEASES_URL,
  STATUS_PAGE_URL,
} from "@/lib/constants/external-urls"
import { useUIStore } from "@/stores/ui/ui-store"

import { AboutCard } from "./about-card"
import { AboutExternalLink } from "./about-external-link"

interface ExternalResourceLink {
  kind: "external"
  key: "docs" | "repo" | "releases" | "community" | "status"
  url: string
  icon: LucideIcon
}

interface ReportResourceAction {
  kind: "report"
  key: "issues"
  icon: LucideIcon
}

type ResourceTile = ExternalResourceLink | ReportResourceAction

/** Balanced 6-tile grid (2×3 on desktop) so there is never an orphan cell (G13). */
const TILES: ResourceTile[] = [
  { kind: "external", key: "docs", url: DOCS_URL, icon: BookOpenIcon },
  { kind: "report", key: "issues", icon: BugIcon },
  { kind: "external", key: "status", url: STATUS_PAGE_URL, icon: ActivityIcon },
  { kind: "external", key: "releases", url: RELEASES_URL, icon: TagsIcon },
  { kind: "external", key: "repo", url: GITHUB_URL, icon: GitBranchIcon },
  { kind: "external", key: "community", url: COMMUNITY_URL, icon: MessagesSquareIcon },
]

const TILE_CLASS =
  "group flex h-auto items-start justify-start gap-3 whitespace-normal rounded-lg border border-border bg-background/40 p-3 text-left font-normal transition-all duration-200 hover:-translate-y-px hover:border-foreground/20 hover:bg-accent/50 hover:shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"

/** Outbound resource links + unified in-app problem report action. */
export function ResourcesCard() {
  const t = useTranslations("settings.about")
  const requestReportProblem = useUIStore((s) => s.requestReportProblem)

  return (
    <AboutCard
      icon={ExternalLinkIcon}
      title={t("resources.title")}
      testid="about-resources-card"
      contentClassName="grid grid-cols-1 gap-2 sm:grid-cols-2"
    >
      {TILES.map((tile) => {
        const Icon = tile.icon
        if (tile.kind === "report") {
          return (
            <button
              key={tile.key}
              type="button"
              onClick={() => requestReportProblem({ surface: "about" })}
              data-testid={`resource-${tile.key}`}
              className={TILE_CLASS}
            >
              <span
                aria-hidden
                className="flex size-8 shrink-0 items-center justify-center rounded-md border border-transparent bg-card shadow-(--card-shadow) text-muted-foreground transition-colors group-hover:text-foreground"
              >
                <Icon className="size-4" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-1.5">
                  <span className="min-w-0 truncate text-sm font-medium">
                    {t(`resources.${tile.key}.label`)}
                  </span>
                  <Badge variant="secondary" className="text-[10px]">
                    {t("resources.issues.badge")}
                  </Badge>
                </span>
                <span className="mt-0.5 block text-xs text-pretty text-muted-foreground">
                  {t(`resources.${tile.key}.description`)}
                </span>
              </span>
            </button>
          )
        }
        return (
          <AboutExternalLink
            key={tile.key}
            href={tile.url}
            data-testid={`resource-${tile.key}`}
            className={TILE_CLASS}
          >
            <span
              aria-hidden
              className="flex size-8 shrink-0 items-center justify-center rounded-md border border-transparent bg-card shadow-(--card-shadow) text-muted-foreground transition-colors group-hover:text-foreground"
            >
              <Icon className="size-4" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="flex items-center gap-1">
                <span className="min-w-0 truncate text-sm font-medium">
                  {t(`resources.${tile.key}.label`)}
                </span>
                <ExternalLinkIcon
                  aria-hidden
                  className="size-3 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100"
                />
              </span>
              <span className="mt-0.5 block text-xs text-pretty text-muted-foreground">
                {t(`resources.${tile.key}.description`)}
              </span>
            </span>
          </AboutExternalLink>
        )
      })}
    </AboutCard>
  )
}
