"use client"

/**
 * The chat dock's start page (ADR-0214, D7): what an empty dock — or a `+` on
 * its tab strip — opens on.
 *
 * A browser's new-tab page in shape, a task launcher in content: the omnibox,
 * this task's tools, then what there is to open — its artifacts, what runs on
 * this computer (desktop), the links it shared, and recent pages, which are
 * global (R12) and labelled so. A list with nothing in it is not drawn.
 *
 * It never starts Chromium: an address it opens becomes a page tab in this
 * tab's place (`onOpenPage`), and the browser panel picks the engine when the
 * tab is shown. There is no "Browser" tool for the same reason — a page is
 * opened by its address, and the task's open pages are tabs already.
 *
 * Widths follow the page's own container, not the window: the dock is dragged
 * from a phone's width to most of the screen.
 */

import { useMemo } from "react"
import type { UIMessage } from "ai"
import { useTranslations } from "next-intl"
import { GlobeIcon, LinkIcon } from "lucide-react"

import { getArtifactTypeIcon } from "@/components/artifacts/artifact-icons"
import { historyLabel } from "@/components/browser/browser-history-menu"
import { BrowserLocalPreviews } from "@/components/browser/browser-local-previews"
import { LocalChromiumInstall } from "@/components/browser/local-chromium-install"
import { ActionList, ActionRow, ActionSection } from "@/components/surface/action-list"
import { Surface } from "@/components/surface/surface"
import { useLocalBrowser } from "@/hooks/browser/use-local-browser"
import { useRecentPages } from "@/hooks/browser/use-recent-pages"
import { collectAssistantOutputFiles, collectSharedLinks } from "@/lib/chat/session-links"
import { isTauri } from "@/lib/tauri"
import { useArtifactStore } from "@/stores/artifact/artifact-store"
import type { Artifact } from "@cognia/plugin-contract/types/artifact/artifact"

import { DockOmnibox } from "./dock-omnibox"
import { DockToolDeck } from "./dock-tool-deck"

const ARTIFACT_LIMIT = 6
const LINK_LIMIT = 5
const RECENT_LIMIT = 6

export interface DockNewTabPageProps {
  sessionId: string | null
  messages: readonly UIMessage[]
  /** Open a session panel in place of this tab. */
  onOpenPanel: (panelId: string) => void
  /** Open an address as a page tab in place of this tab. */
  onOpenPage: (url: string) => void
  /** The desktop host: dev servers, local files and local Chromium. */
  desktop?: boolean
}

function toTime(value: unknown): number {
  if (typeof value === "number") return value
  if (value instanceof Date) return value.getTime()
  if (typeof value === "string") return Date.parse(value) || 0
  return 0
}

export function DockNewTabPage({
  sessionId,
  messages,
  onOpenPanel,
  onOpenPage,
  desktop = isTauri(),
}: DockNewTabPageProps) {
  const t = useTranslations("contextWorkbench.newTab")
  const setActiveArtifact = useArtifactStore((state) => state.setActiveArtifact)
  const allArtifacts = useArtifactStore((state) => state.artifacts)
  const local = useLocalBrowser({ enabled: desktop })
  const { recent } = useRecentPages(RECENT_LIMIT)

  const artifacts = useMemo<Artifact[]>(
    () =>
      sessionId
        ? Object.values(allArtifacts)
            .filter((artifact) => artifact.sessionId === sessionId)
            .sort((a, b) => toTime(b.updatedAt) - toTime(a.updatedAt))
            .slice(0, ARTIFACT_LIMIT)
        : [],
    [allArtifacts, sessionId]
  )
  const links = useMemo(
    () => collectSharedLinks(messages, collectAssistantOutputFiles(messages)).slice(0, LINK_LIMIT),
    [messages]
  )

  const chromiumReady = Boolean(local.status?.installed)
  const showInstall = desktop && local.supported && local.status !== null && !chromiumReady

  return (
    <div className="@container h-full overflow-y-auto" data-testid="dock-new-tab-page">
      <div className="mx-auto flex w-full max-w-4xl flex-col gap-5 px-3 pt-3 pb-8 @md:gap-6 @md:px-6 @md:pt-6 @3xl:pt-10">
        <DockOmnibox desktop={desktop} onOpenPage={onOpenPage} />

        <DockToolDeck
          sessionId={sessionId}
          chromiumReady={chromiumReady}
          onOpenPanel={onOpenPanel}
          onOpenPage={onOpenPage}
        />

        {showInstall ? (
          <Surface
            as="section"
            radius="panel"
            className="border p-3"
            aria-label={t("installTitle")}
            data-testid="dock-new-tab-install"
          >
            <p className="mb-1 text-sm font-medium">{t("installTitle")}</p>
            <LocalChromiumInstall local={local} />
          </Surface>
        ) : null}

        {/* Two columns once there is room; an odd last list takes the full line. */}
        <div className="grid items-start gap-5 @md:gap-6 @3xl:grid-cols-2 @3xl:*:last:odd:col-span-2">
          {artifacts.length > 0 ? (
            <ActionSection title={t("artifacts")}>
              <ActionList>
                {artifacts.map((artifact) => (
                  <ActionRow
                    key={artifact.id}
                    icon={getArtifactTypeIcon(artifact.type, "size-4")}
                    label={artifact.title}
                    onClick={() => setActiveArtifact(artifact.id, sessionId)}
                    data-testid={`dock-new-tab-artifact-${artifact.id}`}
                  />
                ))}
              </ActionList>
            </ActionSection>
          ) : null}

          {desktop ? <BrowserLocalPreviews sessionId={sessionId} onOpen={onOpenPage} /> : null}

          {links.length > 0 ? (
            <ActionSection title={t("taskLinks")}>
              <ActionList>
                {links.map((url) => (
                  <ActionRow
                    key={url}
                    icon={<LinkIcon />}
                    label={historyLabel(url)}
                    title={url}
                    onClick={() => onOpenPage(url)}
                  />
                ))}
              </ActionList>
            </ActionSection>
          ) : null}

          {recent.length > 0 ? (
            <ActionSection title={t("recent")}>
              <ActionList>
                {recent.map((url) => (
                  <ActionRow
                    key={url}
                    icon={<GlobeIcon />}
                    label={historyLabel(url)}
                    title={url}
                    onClick={() => onOpenPage(url)}
                  />
                ))}
              </ActionList>
            </ActionSection>
          ) : null}
        </div>
      </div>
    </div>
  )
}
