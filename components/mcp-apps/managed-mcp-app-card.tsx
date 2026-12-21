"use client"

/**
 * Managed container card for rendering an interactive MCP App inside a chat tool result.
 *
 * Loads the app resource, collects user approval for requested CSP origins and
 * browser permissions, mediates tool/link/download confirmations, and manages quarantined downloads.
 */

import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import { PersonalCredentialRefusedError } from "@/lib/execution/personal-credential"

import type {
  McpUiDisplayMode,
  McpUiResourceCsp,
  McpUiResourcePermissions,
} from "@modelcontextprotocol/ext-apps/app-bridge"
import type { ToolUIPart } from "ai"
import { Maximize2Icon, Minimize2Icon } from "lucide-react"
import { useTranslations } from "next-intl"
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"

import { useConfirmDialog } from "@/components/shared/confirm-dialog"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { openExternal } from "@/lib/tauri/opener"
import {
  callMcpAppTool,
  getMcpAppToolRisk,
  loadMcpAppForTool,
  resolveMcpAppToolCredentialContext,
  promoteMcpAppDownload,
  type LoadedMcpApp,
} from "@/lib/mcp/apps-runtime"
import type { McpAppApprovals } from "@/lib/mcp/apps-sandbox"
import type { McpResultBlock } from "@/lib/chat/parts-extensions"
import { McpAppFrame } from "./mcp-app-frame"

const CSP_KEYS = ["connectDomains", "resourceDomains", "frameDomains", "baseUriDomains"] as const
const INLINE_ONLY: readonly McpUiDisplayMode[] = ["inline"]
const INLINE_AND_FULLSCREEN: readonly McpUiDisplayMode[] = ["inline", "fullscreen"]

/**
 * Fullscreen lifts the card into the browser's top layer (Popover API), which
 * escapes ancestor transforms and stacking without moving the node: moving it
 * (a portal) would remount the sandboxed iframe and lose the app's state. A
 * WebView without the API (iOS 16) offers only inline.
 */
function supportsTopLayer(): boolean {
  return typeof HTMLElement !== "undefined" && "showPopover" in HTMLElement.prototype
}

function isPopoverOpen(element: HTMLElement): boolean {
  try {
    return element.matches(":popover-open")
  } catch {
    return false
  }
}
const PERMISSION_KEYS = ["camera", "microphone", "geolocation", "clipboardWrite"] as const

/** Props for `ManagedMcpAppCard`. */
export interface ManagedMcpAppCardProps {
  part: ToolUIPart
  namespacedToolName: string
  sessionId: string
  blocks?: McpResultBlock[]
}

/** Load and render a sandboxed MCP App card with origin, permission, tool-call, and download approvals. */
export function ManagedMcpAppCard({
  part,
  namespacedToolName,
  sessionId,
  blocks,
}: ManagedMcpAppCardProps) {
  const t = useTranslations("mcpApps")
  const [app, setApp] = useState<LoadedMcpApp>()
  const [loadError, setLoadError] = useState(false)
  const [approved, setApproved] = useState<Set<string>>(() => new Set())
  const [quarantine, setQuarantine] = useState<Array<{ id: number; contents: unknown[] }>>([])
  const nextQuarantineId = useRef(1)
  const [displayMode, setDisplayMode] = useState<McpUiDisplayMode>("inline")
  const [fullscreenAvailable] = useState(supportsTopLayer)
  const [section, setSection] = useState<HTMLElement | null>(null)
  const isFullscreen = displayMode === "fullscreen"
  // Every request the sandboxed app makes is answered on its own, in order, by
  // the same themed dialog; unmounting the card denies anything still pending.
  // In fullscreen the dialog renders inside the top-layer card, or it would
  // sit beneath it.
  const { confirm, dialog: approvalDialog } = useConfirmDialog({
    container: isFullscreen ? section : null,
  })

  useEffect(() => {
    let disposed = false
    void resolveMcpAppToolCredentialContext(sessionId, part.toolCallId)
      .then((credentialContext) =>
        disposed
          ? undefined
          : loadMcpAppForTool(namespacedToolName, sessionId, { credentialContext })
      )
      .then((loaded) => {
        if (!disposed) setApp(loaded)
      })
      .catch((error: unknown) => {
        if (!disposed && !(error instanceof PersonalCredentialRefusedError)) setLoadError(true)
      })
    return () => {
      disposed = true
    }
  }, [namespacedToolName, sessionId, part.toolCallId])

  const requested = useMemo(() => requestedApprovals(app?.csp, app?.permissions), [app])
  const allApproved = requested.every((entry) => approved.has(entry.id))
  const approvals = useMemo(
    () => (app && allApproved ? approveAll(app.csp, app.permissions) : {}),
    [allApproved, app]
  )
  const provenance = useMemo(
    () =>
      app
        ? {
            serverId: app.server.id,
            serverName: app.server.name,
            resourceUri: app.resourceUri,
          }
        : undefined,
    [app]
  )

  const authorizeToolCall = useCallback(
    async (request: { name: string }) => {
      if (!app) return false
      const risk = getMcpAppToolRisk(app.server, request.name)
      const first = await confirm({
        title: t("toolCall.title", { tool: request.name }),
        description: t("toolCall.description", {
          server: app.server.name,
          tool: request.name,
          risk: t(`risk.${risk}`),
        }),
        confirmLabel: t("toolCall.allow"),
        cancelLabel: t("deny"),
        destructive: risk === "destructive",
        testid: "mcp-app-approve-tool",
      })
      if (!first || risk !== "destructive") return first
      // Destructive calls need a second, separate yes.
      return confirm({
        title: t("destructiveToolCall.title"),
        description: t("destructiveToolCall.description", { tool: request.name }),
        confirmLabel: t("destructiveToolCall.allow", { tool: request.name }),
        cancelLabel: t("deny"),
        destructive: true,
        testid: "mcp-app-approve-destructive",
      })
    },
    [app, confirm, t]
  )
  const callTool = useCallback(
    async (request: { name: string; arguments?: Record<string, unknown> }) => {
      if (!app) return { isError: true, content: [] }
      return callMcpAppTool({
        credentialContext: { localAuthorization: LOCAL_PERSON_RUN },
        serverId: app.server.id,
        toolName: request.name,
        args: request.arguments,
        scopeId: sessionId,
      })
    },
    [app, sessionId]
  )
  const confirmOpenLink = useCallback(
    (request: { hostname: string }) =>
      confirm({
        title: t("openLink.title"),
        description: t("openLink.description", { hostname: request.hostname }),
        confirmLabel: t("openLink.allow"),
        cancelLabel: t("deny"),
        testid: "mcp-app-approve-link",
      }),
    [confirm, t]
  )
  const confirmDownload = useCallback(
    () =>
      confirm({
        title: t("download.title"),
        description: t("download.description"),
        confirmLabel: t("download.allow"),
        cancelLabel: t("deny"),
        testid: "mcp-app-approve-download",
      }),
    [confirm, t]
  )
  const quarantineDownload = useCallback((contents: unknown[]) => {
    const id = nextQuarantineId.current++
    setQuarantine((current) => [...current, { id, contents }])
  }, [])

  const toolInput = useMemo(() => (isRecord(part.input) ? part.input : undefined), [part.input])
  const toolResult = useMemo(
    () => ({
      content: blocks ?? [],
      structuredContent: isRecord(part.output) ? part.output : undefined,
    }),
    [blocks, part.output]
  )

  const handleRequestDisplayMode = useCallback(
    (mode: McpUiDisplayMode): McpUiDisplayMode => {
      const next: McpUiDisplayMode =
        mode === "fullscreen" && fullscreenAvailable ? "fullscreen" : "inline"
      setDisplayMode(next)
      return next
    },
    [fullscreenAvailable]
  )

  useLayoutEffect(() => {
    if (!isFullscreen || !section) return
    if (!isPopoverOpen(section)) section.showPopover()
    return () => {
      // Dropping the attribute already hides it; an unmount mid-fullscreen does not.
      if (section.hasAttribute("popover") && isPopoverOpen(section)) section.hidePopover()
    }
  }, [isFullscreen, section])

  useEffect(() => {
    if (!isFullscreen) return
    const onKeyDown = (event: KeyboardEvent) => {
      // An open dialog inside the card consumes its own Escape first.
      if (event.key === "Escape" && !event.defaultPrevented) setDisplayMode("inline")
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [isFullscreen])

  if (!app) {
    return loadError ? (
      <div role="alert" className="rounded-md border border-destructive/40 p-3 text-sm">
        {t("resourceError")}
      </div>
    ) : null
  }

  return (
    <section
      ref={setSection}
      {...(isFullscreen ? { popover: "manual" as const } : {})}
      className={
        isFullscreen
          ? // Author styles replace the UA popover box (fit-content, centered, Canvas colors).
            "fixed inset-4 m-0 flex h-auto max-h-none w-auto max-w-none flex-col space-y-3 overflow-auto rounded-lg border bg-background p-4 text-foreground shadow-2xl"
          : "space-y-3 rounded-md border p-3"
      }
      data-testid="managed-mcp-app"
      data-display-mode={displayMode}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="text-xs text-muted-foreground">
          {t("provenance", { server: app.server.name, uri: app.resourceUri })}
        </div>
        {allApproved && fullscreenAvailable && (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-7 shrink-0"
            onClick={() => setDisplayMode((m) => (m === "fullscreen" ? "inline" : "fullscreen"))}
            aria-label={isFullscreen ? t("exitFullscreen") : t("enterFullscreen")}
            title={isFullscreen ? t("exitFullscreen") : t("enterFullscreen")}
          >
            {isFullscreen ? (
              <Minimize2Icon className="size-3.5" />
            ) : (
              <Maximize2Icon className="size-3.5" />
            )}
          </Button>
        )}
      </div>
      {!allApproved ? (
        <div className="space-y-2">
          <p className="text-sm font-medium">{t("reviewTitle")}</p>
          {requested.map((entry) => (
            <label key={entry.id} className="flex items-start gap-2 text-sm">
              <Checkbox
                checked={approved.has(entry.id)}
                onCheckedChange={(checked) =>
                  setApproved((current) => {
                    const next = new Set(current)
                    if (checked === true) next.add(entry.id)
                    else next.delete(entry.id)
                    return next
                  })
                }
                aria-label={entry.label}
              />
              <span>{entry.label}</span>
            </label>
          ))}
        </div>
      ) : provenance ? (
        <McpAppFrame
          html={app.html}
          csp={app.csp}
          permissions={app.permissions}
          approvals={approvals}
          provenance={provenance}
          toolInput={toolInput}
          toolResult={toolResult}
          authorizeToolCall={authorizeToolCall}
          callTool={callTool}
          confirmOpenLink={confirmOpenLink}
          openLink={openExternal}
          confirmDownload={confirmDownload}
          quarantineDownload={quarantineDownload}
          displayMode={displayMode}
          availableDisplayModes={fullscreenAvailable ? INLINE_AND_FULLSCREEN : INLINE_ONLY}
          onRequestDisplayMode={handleRequestDisplayMode}
        />
      ) : null}
      {quarantine.map((item) => (
        <div key={item.id} className="flex items-center justify-between gap-2 rounded border p-2">
          <span className="text-xs">
            {t("quarantinedDownload", { count: item.contents.length })}
          </span>
          <div className="flex gap-1">
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                void promoteMcpAppDownload(app.server, sessionId, item.contents, {
                  credentialContext: { localAuthorization: LOCAL_PERSON_RUN },
                }).then((saved) => {
                  if (saved > 0) {
                    setQuarantine((current) =>
                      current.filter((candidate) => candidate.id !== item.id)
                    )
                  }
                })
              }}
            >
              {t("saveDownload")}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() =>
                setQuarantine((current) => current.filter((candidate) => candidate.id !== item.id))
              }
            >
              {t("discardDownload")}
            </Button>
          </div>
        </div>
      ))}
      {approvalDialog}
    </section>
  )
}

function requestedApprovals(
  csp?: McpUiResourceCsp,
  permissions?: McpUiResourcePermissions
): Array<{ id: string; label: string }> {
  const entries: Array<{ id: string; label: string }> = []
  for (const key of CSP_KEYS) {
    for (const origin of csp?.[key] ?? []) {
      entries.push({ id: `origin:${key}:${origin}`, label: `${key}: ${origin}` })
    }
  }
  for (const key of PERMISSION_KEYS) {
    if (permissions?.[key]) entries.push({ id: `permission:${key}`, label: key })
  }
  return entries
}

function approveAll(
  csp?: McpUiResourceCsp,
  permissions?: McpUiResourcePermissions
): McpAppApprovals {
  return {
    origins: Object.fromEntries(CSP_KEYS.map((key) => [key, csp?.[key] ?? []])),
    permissions: Object.fromEntries(
      PERMISSION_KEYS.map((key) => [key, Boolean(permissions?.[key])])
    ),
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}
