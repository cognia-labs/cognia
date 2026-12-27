"use client"

/**
 * This task's tools on the dock start page: one sheet of up to four cells, each
 * opening its panel in place of the start page, with the rest under "More
 * tools". The terminal is the bottom panel rather than a dock tab (R7), so its
 * cell toggles it.
 */

import { useMemo, useState, useSyncExternalStore, type ComponentType, type ReactNode } from "react"
import { useTranslations } from "next-intl"
import {
  ChevronDownIcon,
  FileDiffIcon,
  PuzzleIcon,
  SquareTerminalIcon,
  StoreIcon,
} from "lucide-react"

import { BrowserExtensionsPanel } from "@/components/browser/extensions/browser-extensions-panel"
import { ACTION_CELL_CLASS, ActionSection } from "@/components/surface/action-list"
import { Surface } from "@/components/surface/surface"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { useSessionResourceChanges } from "@/hooks/chat/use-session-resource-changes"
import {
  getActiveContextResource,
  getActiveContextRevision,
  getActiveWorkbenchPanels,
  subscribeActiveContext,
} from "@/lib/context-workbench/active-context"
import { resolveWorkbenchPanelLabel } from "@/lib/context-workbench/panel-label"
import { contextPanelRegistry } from "@/lib/context-workbench/panel-registry"
import { terminalAvailable } from "@/lib/terminal/pick-transport"
import { cn } from "@/lib/utils"
import { useTerminalStore } from "@/stores/terminal/terminal-store"

import { DOCK_SESSION_PANEL_META, NEW_TAB_PANEL_ID } from "./dock-panel-meta"

/** The tools drawn as cells, in this order, when the task has them. */
export const NEW_TAB_TOOL_PANEL_IDS = ["workspace", "session-sidechat", "metadata"]

/** Panels the page never offers as tools: pages are opened by address. */
const NOT_A_TOOL = new Set([NEW_TAB_PANEL_ID, "browser"])

/** Where local Chromium's extensions come from. */
export const CHROME_WEB_STORE_URL = "https://chromewebstore.google.com/"

/**
 * Columns per cell count, so no row ends in a hole: four go 2×2 and then in one
 * line; three give the first a line of its own until all fit beside each other.
 */
const DECK_COLUMNS: Record<number, string> = {
  1: "grid-cols-1",
  2: "grid-cols-2",
  3: "grid-cols-2 *:first:col-span-2 @md:grid-cols-3 @md:*:first:col-span-1",
  4: "grid-cols-2 @md:grid-cols-4",
}

interface ToolEntry {
  id: string
  label: string
  icon: ComponentType<{ className?: string }>
  /**
   * Why the tool cannot work here. It stays clickable: the panel it opens
   * explains the reason and carries the step that fixes it.
   */
  unavailableReason?: string
}

/** The session surface's panels as the workbench published them. */
function useAvailablePanels(): ToolEntry[] {
  const t = useTranslations()
  const tAvailability = useTranslations("contextWorkbench.availability")
  const revision = useSyncExternalStore(
    subscribeActiveContext,
    getActiveContextRevision,
    getActiveContextRevision
  )
  return useMemo(() => {
    void revision
    // The page renders inside the session surface, which is the host the
    // workbench published last; anything else (a stale artifact host) has no
    // session tools to offer.
    if (getActiveContextResource()?.kind !== "session") return []
    return getActiveWorkbenchPanels()
      .filter((panel) => !NOT_A_TOOL.has(panel.id))
      .map((panel) => ({
        id: panel.id,
        label: resolveWorkbenchPanelLabel(t, panel, panel.labelKey),
        icon:
          DOCK_SESSION_PANEL_META[panel.id]?.icon ??
          contextPanelRegistry.get(panel.id)?.icon ??
          PuzzleIcon,
        ...(panel.unavailable
          ? { unavailableReason: tAvailability(`reasons.${panel.unavailable.reason}.short`) }
          : {}),
      }))
  }, [revision, t, tAvailability])
}

export interface DockToolDeckProps {
  sessionId: string | null
  /** Local Chromium is ready, so its extensions can be managed. */
  chromiumReady: boolean
  onOpenPanel: (panelId: string) => void
  onOpenPage: (url: string) => void
}

export function DockToolDeck({
  sessionId,
  chromiumReady,
  onOpenPanel,
  onOpenPage,
}: DockToolDeckProps) {
  const t = useTranslations("contextWorkbench.newTab")
  const [extensionsOpen, setExtensionsOpen] = useState(false)
  const terminalOpen = useTerminalStore((state) => state.panelOpen)
  const toggleTerminal = useTerminalStore((state) => state.togglePanel)
  const panels = useAvailablePanels()

  const tools = NEW_TAB_TOOL_PANEL_IDS.map((id) => panels.find((panel) => panel.id === id)).filter(
    (panel): panel is ToolEntry => Boolean(panel)
  )
  const moreTools = panels.filter((panel) => !NEW_TAB_TOOL_PANEL_IDS.includes(panel.id))
  const terminal = terminalAvailable()
  const cells = tools.length + (terminal ? 1 : 0)
  if (cells === 0 && moreTools.length === 0 && !chromiumReady) return null

  return (
    <ActionSection
      title={t("tools")}
      action={
        moreTools.length > 0 || chromiumReady ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 gap-1 px-2 text-xs font-medium text-muted-foreground"
                data-testid="dock-new-tab-more-tools"
              >
                {t("moreTools")}
                <ChevronDownIcon className="size-3.5" aria-hidden />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="max-h-80 min-w-52 overflow-y-auto">
              {moreTools.map((tool) => (
                <DropdownMenuItem
                  key={tool.id}
                  data-unavailable={tool.unavailableReason ? true : undefined}
                  onSelect={() => onOpenPanel(tool.id)}
                >
                  <tool.icon className={cn("size-4", tool.unavailableReason && "opacity-60")} />
                  {tool.unavailableReason ? (
                    <span className="flex min-w-0 flex-col">
                      <span className="truncate">{tool.label}</span>
                      <span className="truncate text-xs text-muted-foreground">
                        {tool.unavailableReason}
                      </span>
                    </span>
                  ) : (
                    tool.label
                  )}
                </DropdownMenuItem>
              ))}
              {chromiumReady ? (
                <>
                  {moreTools.length > 0 ? <DropdownMenuSeparator /> : null}
                  <DropdownMenuItem
                    onSelect={() => setExtensionsOpen(true)}
                    data-testid="dock-new-tab-extensions"
                  >
                    <PuzzleIcon className="size-4" />
                    {t("extensions")}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onSelect={() => onOpenPage(CHROME_WEB_STORE_URL)}
                    data-testid="dock-new-tab-web-store"
                  >
                    <StoreIcon className="size-4" />
                    {t("chromeWebStore")}
                  </DropdownMenuItem>
                </>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null
      }
    >
      {cells > 0 ? (
        <Surface radius="panel" className="overflow-hidden border">
          {/* Every cell draws its right and bottom hairline; the sheet clips the
              outermost ones, so any column count gets only the inner lines. */}
          <div className={cn("-mr-px -mb-px grid", DECK_COLUMNS[cells])}>
            {tools.map((tool) =>
              tool.id === "workspace" ? (
                <DeckCell
                  key={tool.id}
                  icon={FileDiffIcon}
                  label={t("changes")}
                  unavailableReason={tool.unavailableReason}
                  detail={<ChangeTotals sessionId={sessionId} />}
                  onClick={() => onOpenPanel(tool.id)}
                  testId={`dock-new-tab-tool-${tool.id}`}
                />
              ) : (
                <DeckCell
                  key={tool.id}
                  icon={tool.icon}
                  label={tool.label}
                  unavailableReason={tool.unavailableReason}
                  onClick={() => onOpenPanel(tool.id)}
                  testId={`dock-new-tab-tool-${tool.id}`}
                />
              )
            )}
            {terminal ? (
              <DeckCell
                icon={SquareTerminalIcon}
                label={t("terminal")}
                pressed={terminalOpen}
                detail={terminalOpen ? t("terminalOpen") : null}
                onClick={toggleTerminal}
                testId="dock-new-tab-tool-terminal"
              />
            ) : null}
          </div>
        </Surface>
      ) : null}
      {/* Settings mode: no page is open for the panel to act on. */}
      <Dialog open={extensionsOpen} onOpenChange={setExtensionsOpen}>
        <DialogContent className="max-w-md p-0" data-testid="dock-new-tab-extensions-dialog">
          <DialogTitle className="sr-only">{t("extensions")}</DialogTitle>
          <BrowserExtensionsPanel backend="local-chromium" />
        </DialogContent>
      </Dialog>
    </ActionSection>
  )
}

/** The task's change totals, or nothing while there are none. */
function ChangeTotals({ sessionId }: { sessionId: string | null }) {
  const t = useTranslations("contextWorkbench.summaryCard")
  const { totals } = useSessionResourceChanges(sessionId)
  if (totals.files === 0) return null
  if (!totals.linesKnown) return t("changesFiles", { count: totals.files })
  return (
    <span className="font-mono">
      <span className="text-success-ink">{`+${totals.insertions}`}</span>{" "}
      <span className="text-destructive">{`−${totals.deletions}`}</span>
    </span>
  )
}

function DeckCell({
  icon: Icon,
  label,
  detail,
  unavailableReason,
  pressed,
  onClick,
  testId,
}: {
  icon: ComponentType<{ className?: string }>
  label: string
  /** What the tool holds right now, at the cell's far corner. */
  detail?: ReactNode
  unavailableReason?: string
  pressed?: boolean
  onClick: () => void
  testId: string
}) {
  return (
    <button
      type="button"
      className={cn(
        "flex min-w-0 flex-col gap-2.5 border-r border-b border-border/60 p-3 text-left",
        ACTION_CELL_CLASS
      )}
      aria-pressed={pressed}
      onClick={onClick}
      data-testid={testId}
      data-unavailable={unavailableReason ? true : undefined}
    >
      <span className="flex h-4 w-full items-center justify-between gap-2">
        <Icon
          className={cn(
            "size-4 shrink-0",
            unavailableReason ? "text-muted-foreground/60" : "text-foreground/80"
          )}
        />
        {!unavailableReason && detail ? (
          <span className="min-w-0 truncate text-xs text-muted-foreground tabular-nums">
            {detail}
          </span>
        ) : null}
      </span>
      <span className="w-full min-w-0">
        <span
          className={cn(
            "block truncate text-sm font-medium",
            unavailableReason && "text-muted-foreground"
          )}
        >
          {label}
        </span>
        {unavailableReason ? (
          <span className="block truncate text-xs text-muted-foreground">{unavailableReason}</span>
        ) : null}
      </span>
    </button>
  )
}
