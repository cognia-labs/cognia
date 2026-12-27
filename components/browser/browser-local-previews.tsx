"use client"

/**
 * Everything on this computer the browser can preview, in one list (ADR-0201):
 * running dev servers, files and folders Cognia serves, and the project's launch
 * configurations. Starting a configuration types its command into a new
 * integrated-terminal tab and opens the page once the port answers.
 */

import { FileIcon, FolderIcon, GlobeIcon, PlayIcon, RefreshCwIcon, SquareIcon } from "lucide-react"
import { useTranslations } from "next-intl"
import { useState, type ReactNode } from "react"
import { toast } from "sonner"
import { open as openDialog } from "@tauri-apps/plugin-dialog"

import { historyLabel } from "@/components/browser/browser-history-menu"
import {
  ACTION_CELL_CLASS,
  ActionList,
  ActionNote,
  ActionRow,
  ActionSection,
} from "@/components/surface/action-list"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { useLocalPreviews } from "@/hooks/browser/use-local-previews"
import {
  buildLaunchCommand,
  launchPort,
  type LaunchConfiguration,
} from "@/lib/browser/launch-config"
import {
  serveLocalFile,
  stopLocalFile,
  type DevServer,
  type ServedLocalFile,
} from "@/lib/browser/local-content-client"
import { cn } from "@/lib/utils"

/** Rows shown before the rest go behind "Show more". */
export const LOCAL_PREVIEW_LIMIT = 5

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function splitPath(path: string): { name: string; parent: string } {
  const trimmed = path.replace(/[\\/]+$/, "")
  const cut = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"))
  return { name: trimmed.slice(cut + 1) || path, parent: trimmed.slice(0, cut) }
}

export interface BrowserLocalPreviewsProps {
  /** The chat task whose working directory holds the launch file, if any. */
  sessionId?: string | null
  /** Open a page once its server answers. */
  onOpen: (url: string) => void
  className?: string
}

export function BrowserLocalPreviews({
  sessionId = null,
  onOpen,
  className,
}: BrowserLocalPreviewsProps) {
  const t = useTranslations("browserVault.localContent")
  const tCommon = useTranslations("browserVault.common")
  const previews = useLocalPreviews(sessionId)
  const [expanded, setExpanded] = useState(false)
  const [picking, setPicking] = useState<"file" | "folder" | null>(null)

  const pick = async (kind: "file" | "folder") => {
    if (picking) return
    setPicking(kind)
    try {
      const picked = await openDialog({ multiple: false, directory: kind === "folder" })
      const path = Array.isArray(picked) ? picked[0] : picked
      if (path) onOpen((await serveLocalFile(path)).url)
    } catch {
      toast.error(t("serveFailed"))
    } finally {
      setPicking(null)
    }
  }

  const start = async (config: LaunchConfiguration) => {
    const { name } = config
    try {
      const outcome = await previews.start(config)
      if (!outcome) return
      if (outcome.kind === "ready" || outcome.kind === "reused") onOpen(outcome.url)
      else if (outcome.kind === "started") toast.success(t("started", { name }))
      else toast.error(t("timeout", { name, port: outcome.port }))
    } catch (error) {
      toast.error(t("startFailed", { name, message: errorText(error) }))
    }
  }

  const stop = (item: ServedLocalFile) =>
    stopLocalFile(item.root).catch(() => {
      toast.error(t("stopFailed"))
    })

  const serverRow = (server: DevServer) => (
    <ActionRow
      key={server.url}
      icon={<GlobeIcon />}
      label={server.title || historyLabel(server.url)}
      meta={
        server.process
          ? t("portWithProcess", { port: server.port, process: server.process })
          : t("port", { port: server.port })
      }
      aria-label={t("openServer", { url: server.url })}
      onClick={() => onOpen(server.url)}
    />
  )

  const servedRow = (item: ServedLocalFile) => {
    const { name, parent } = splitPath(item.path)
    return (
      <ActionRow
        key={item.root}
        icon={item.url.endsWith("/") ? <FolderIcon /> : <FileIcon />}
        label={name}
        description={parent}
        title={item.path}
        onClick={() => onOpen(item.url)}
        action={
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            aria-label={t("stop", { name })}
            title={t("stop", { name })}
            onClick={() => void stop(item)}
          >
            <SquareIcon />
          </Button>
        }
      />
    )
  }

  const configurationRow = (config: LaunchConfiguration) => {
    const port = launchPort(config)
    const running = port !== null && previews.listening.has(port)
    const busy = previews.starting === config.name
    const command = buildLaunchCommand(config)
    return (
      <ActionRow
        key={config.name}
        icon={busy ? <Spinner /> : running ? <GlobeIcon /> : <PlayIcon />}
        label={config.name}
        description={<span className="font-mono">{command}</span>}
        meta={busy ? t("starting") : port ? t("port", { port }) : null}
        title={command}
        aria-label={t(running ? "open" : "start", { name: config.name })}
        disabled={previews.starting !== null}
        onClick={() => void start(config)}
        data-testid={`browser-launch-config-${config.name}`}
      />
    )
  }

  const rows: ReactNode[] = [
    ...previews.servers.map(serverRow),
    ...previews.served.map(servedRow),
    ...previews.configurations.map(configurationRow),
  ]
  const hidden = expanded ? 0 : Math.max(0, rows.length - LOCAL_PREVIEW_LIMIT)
  const firstLoad = previews.loading && rows.length === 0

  return (
    <ActionSection
      title={t("title")}
      className={className}
      data-testid="browser-local-previews"
      action={
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          className="text-muted-foreground"
          aria-label={tCommon("refresh")}
          disabled={previews.loading || previews.starting !== null}
          onClick={() => void previews.refresh()}
        >
          <RefreshCwIcon className={cn("size-3.5", previews.loading && "animate-spin")} />
        </Button>
      }
    >
      <ActionList>
        {firstLoad ? (
          <li className="flex h-10 items-center gap-3 px-3" role="status">
            <span className="sr-only">{tCommon("loading")}</span>
            <Skeleton className="size-4" />
            <Skeleton className="h-3 w-2/5" />
          </li>
        ) : null}
        {hidden > 0 ? rows.slice(0, LOCAL_PREVIEW_LIMIT) : rows}
        {hidden > 0 ? (
          <li>
            <button
              type="button"
              className={cn(
                "flex h-9 w-full items-center pr-3 pl-10 text-left text-xs text-muted-foreground",
                ACTION_CELL_CLASS
              )}
              onClick={() => setExpanded(true)}
            >
              {t("showMore", { count: hidden })}
            </button>
          </li>
        ) : null}
        {previews.serversFailed ? (
          <ActionNote tone="destructive" role="alert">
            {t("devServersFailed")}
          </ActionNote>
        ) : null}
        {previews.launchError ? (
          <ActionNote tone="destructive" role="alert">
            {t("launchFailed", { message: previews.launchError })}
          </ActionNote>
        ) : null}
        {previews.invalid > 0 ? (
          <ActionNote>{t("launchInvalid", { count: previews.invalid })}</ActionNote>
        ) : null}
        {rows.length === 0 &&
        !previews.loading &&
        !previews.serversFailed &&
        !previews.launchError ? (
          <ActionNote>{t(previews.hasProject ? "emptyProject" : "empty")}</ActionNote>
        ) : null}
        <li className="grid grid-cols-2 divide-x divide-border/60">
          {(["file", "folder"] as const).map((kind) => {
            const Icon = kind === "file" ? FileIcon : FolderIcon
            return (
              <button
                key={kind}
                type="button"
                className={cn(
                  "flex h-10 min-w-0 items-center gap-3 px-3 text-left text-sm",
                  ACTION_CELL_CLASS
                )}
                disabled={picking !== null}
                onClick={() => void pick(kind)}
              >
                {picking === kind ? (
                  <Spinner className="size-4 shrink-0" />
                ) : (
                  <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                )}
                <span className="min-w-0 truncate">
                  {t(kind === "file" ? "openFile" : "openFolder")}
                </span>
              </button>
            )
          })}
        </li>
      </ActionList>
    </ActionSection>
  )
}
