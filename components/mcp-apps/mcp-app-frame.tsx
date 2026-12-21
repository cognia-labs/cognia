"use client"

/**
 * Sandboxed iframe host and `AppBridge` transport for rendering an MCP App document.
 *
 * Enforces approved CSP and iframe permissions, forwards tool inputs/results,
 * and routes tool calls, external links, and file downloads through host callbacks.
 */

import type {
  AppBridge,
  McpUiDisplayMode,
  McpUiResourceCsp,
  McpUiResourcePermissions,
} from "@modelcontextprotocol/ext-apps/app-bridge"
import { useLocale, useTranslations } from "next-intl"
import { useEffect, useMemo, useRef, useState } from "react"

import {
  evaluateMcpAppSandbox,
  injectMcpAppCsp,
  MCP_APP_SANDBOX_PROXY_HTML,
  type McpAppApprovals,
} from "@/lib/mcp/apps-sandbox"

interface McpAppToolResult {
  isError?: boolean
  content: unknown[]
  structuredContent?: unknown
}

interface McpAppServerProvenance {
  serverId: string
  serverName: string
  resourceUri: string
}

/** Props for `McpAppFrame`, including approved sandbox policies and host action callbacks. */
export interface McpAppFrameProps {
  html: string
  csp?: McpUiResourceCsp
  permissions?: McpUiResourcePermissions
  approvals: McpAppApprovals
  provenance: McpAppServerProvenance
  toolInput?: Record<string, unknown>
  toolResult?: McpAppToolResult
  authorizeToolCall: (request: {
    name: string
    arguments?: Record<string, unknown>
    provenance: McpAppServerProvenance
  }) => boolean | Promise<boolean>
  callTool: (request: {
    name: string
    arguments?: Record<string, unknown>
    provenance: McpAppServerProvenance
  }) => Promise<McpAppToolResult>
  confirmOpenLink?: (request: {
    url: string
    hostname: string
    provenance: McpAppServerProvenance
  }) => boolean | Promise<boolean>
  openLink?: (url: string) => void | Promise<void>
  confirmDownload?: (request: {
    contents: unknown[]
    provenance: McpAppServerProvenance
  }) => boolean | Promise<boolean>
  quarantineDownload?: (contents: unknown[]) => void | Promise<void>
  displayMode?: McpUiDisplayMode
  /** The modes the host can render; told to the app and enforced on its requests. */
  availableDisplayModes?: readonly McpUiDisplayMode[]
  onRequestDisplayMode?: (mode: McpUiDisplayMode) => McpUiDisplayMode | Promise<McpUiDisplayMode>
}

const DEFAULT_DISPLAY_MODES: readonly McpUiDisplayMode[] = ["inline", "fullscreen"]

function readDocumentTheme(): "light" | "dark" {
  if (typeof document === "undefined") return "light"
  return document.documentElement.classList.contains("dark") ? "dark" : "light"
}

function safeExternalUrl(value: string): URL | undefined {
  try {
    const url = new URL(value)
    const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1"
    if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) return undefined
    if (url.username || url.password) return undefined
    return url
  } catch {
    return undefined
  }
}

/** Evaluate sandbox policy and mount a sandboxed iframe session for an MCP App HTML document. */
export function McpAppFrame(props: McpAppFrameProps) {
  const { html, csp, permissions, approvals, provenance } = props
  const policy = useMemo(
    () => evaluateMcpAppSandbox(csp, permissions, approvals),
    [csp, permissions, approvals]
  )
  // A new document needs a fresh iframe and proxy handshake. Parent renders
  // often replace equivalent approval/provenance objects and tool callbacks.
  const key = useMemo(() => JSON.stringify([html, policy, provenance]), [html, policy, provenance])
  return <McpAppSession key={key} {...props} policy={policy} />
}

function McpAppSession(
  props: McpAppFrameProps & { policy: ReturnType<typeof evaluateMcpAppSandbox> }
) {
  const [{ html, provenance, policy }] = useState(() => ({
    html: props.html,
    provenance: props.provenance,
    policy: props.policy,
  }))
  const latest = useRef(props)
  const initialized = useRef<AppBridge | undefined>(undefined)
  const t = useTranslations("mcpApps")
  const locale = useLocale()
  const localeRef = useRef(locale)
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const [proxyHtml, setProxyHtml] = useState<string>()
  const [height, setHeight] = useState(360)
  const [runtimeError, setRuntimeError] = useState(false)
  const [theme, setTheme] = useState<"light" | "dark">(() => readDocumentTheme())
  const displayMode: McpUiDisplayMode = props.displayMode ?? "inline"
  const availableDisplayModes = props.availableDisplayModes ?? DEFAULT_DISPLAY_MODES

  useEffect(() => {
    localeRef.current = locale
  }, [locale])

  useEffect(() => {
    if (typeof document === "undefined" || typeof MutationObserver === "undefined") return
    const observer = new MutationObserver(() => {
      setTheme(readDocumentTheme())
    })
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class"],
    })
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    const previous = latest.current
    latest.current = props
    if (props.toolInput && props.toolInput !== previous.toolInput)
      void initialized.current?.sendToolInput({ arguments: props.toolInput })
    if (props.toolResult && props.toolResult !== previous.toolResult)
      void initialized.current?.sendToolResult(props.toolResult as never)
  }, [props])

  useEffect(() => {
    initialized.current?.setHostContext?.({
      theme,
      locale,
      displayMode,
      availableDisplayModes: [...availableDisplayModes],
    })
  }, [theme, locale, displayMode, availableDisplayModes])

  useEffect(() => {
    if (!policy.allowed || !iframeRef.current?.contentWindow) return
    let disposed = false
    let bridge: AppBridge | undefined
    let closed = false
    const closeBridge = () => {
      if (closed || !bridge) return
      closed = true
      void bridge.close().catch(() => undefined)
    }

    void import("@modelcontextprotocol/ext-apps/app-bridge")
      .then(async ({ AppBridge, PostMessageTransport }) => {
        if (disposed || !iframeRef.current?.contentWindow) return
        const target = iframeRef.current.contentWindow
        const initialHostContext = {
          theme: readDocumentTheme(),
          locale: localeRef.current,
          displayMode: latest.current.displayMode ?? "inline",
          availableDisplayModes: [
            ...(latest.current.availableDisplayModes ?? DEFAULT_DISPLAY_MODES),
          ],
        }
        bridge = new AppBridge(
          null,
          { name: "cognia", version: "1.0.0" },
          {
            openLinks: {},
            serverTools: {},
            sandbox: { csp: policy.csp, permissions: policy.permissions },
          },
          { hostContext: initialHostContext }
        )
        bridge.oncalltool = async ({ name, arguments: args }) => {
          const request = { name, arguments: args, provenance }
          if (disposed || !(await latest.current.authorizeToolCall(request)) || disposed) {
            return { isError: true, content: [] }
          }
          return (await latest.current.callTool(request)) as never
        }
        bridge.onopenlink = async ({ url: value }) => {
          const { confirmOpenLink, openLink } = latest.current
          const url = safeExternalUrl(value)
          if (!url || !confirmOpenLink || !openLink) return { isError: true }
          const approved = await confirmOpenLink({
            url: url.href,
            hostname: url.hostname,
            provenance,
          })
          if (disposed || !approved) return { isError: true }
          await openLink(url.href)
          return {}
        }
        bridge.ondownloadfile = async ({ contents }) => {
          const { confirmDownload, quarantineDownload } = latest.current
          if (!confirmDownload || !quarantineDownload) return { isError: true }
          const approved = await confirmDownload({
            contents,
            provenance,
          })
          if (disposed || !approved) return { isError: true }
          await quarantineDownload(contents)
          return {}
        }
        bridge.onsizechange = ({ height: requestedHeight }) => {
          if (disposed) return
          if (requestedHeight) setHeight(Math.min(1_200, Math.max(120, requestedHeight)))
        }
        bridge.onrequestdisplaymode = async ({ mode }) => {
          const current = latest.current.displayMode ?? "inline"
          if (disposed) return { mode: current }
          const supported = latest.current.availableDisplayModes ?? DEFAULT_DISPLAY_MODES
          if (!supported.includes(mode)) return { mode: current }
          const next = latest.current.onRequestDisplayMode
            ? await latest.current.onRequestDisplayMode(mode)
            : current
          return { mode: next }
        }
        bridge.onsandboxready = () => {
          if (disposed) return
          void bridge?.sendSandboxResourceReady({
            html: injectMcpAppCsp(html, policy.csp),
            sandbox: policy.sandbox,
            csp: policy.csp,
            permissions: policy.permissions,
          })
        }
        bridge.oninitialized = () => {
          if (disposed) return
          initialized.current = bridge
          bridge?.setHostContext?.({
            theme: readDocumentTheme(),
            locale: localeRef.current,
            displayMode: latest.current.displayMode ?? "inline",
            availableDisplayModes: [
              ...(latest.current.availableDisplayModes ?? DEFAULT_DISPLAY_MODES),
            ],
          })
          const { toolInput, toolResult } = latest.current
          if (toolInput) void bridge?.sendToolInput({ arguments: toolInput })
          if (toolResult) void bridge?.sendToolResult(toolResult as never)
        }
        await bridge.connect(new PostMessageTransport(target, target))
        if (disposed) {
          closeBridge()
          return
        }
        setProxyHtml(MCP_APP_SANDBOX_PROXY_HTML)
      })
      .catch(() => {
        if (!disposed) setRuntimeError(true)
      })

    return () => {
      disposed = true
      initialized.current = undefined
      closeBridge()
    }
  }, [html, policy, provenance])

  if (!policy.allowed) {
    return (
      <div role="alert" className="rounded-md border border-destructive/40 p-3 text-sm">
        {t("approvalRequired")}
      </div>
    )
  }
  if (runtimeError) {
    return (
      <div role="alert" className="rounded-md border border-destructive/40 p-3 text-sm">
        {t("runtimeError")}
      </div>
    )
  }
  return (
    <iframe
      ref={iframeRef}
      title={t("frameTitle", { server: provenance.serverName })}
      sandbox="allow-scripts"
      srcDoc={proxyHtml}
      className={
        displayMode === "fullscreen"
          ? "h-[80vh] w-full rounded-md border bg-background"
          : "w-full rounded-md border bg-background"
      }
      style={displayMode === "fullscreen" ? undefined : { height }}
    />
  )
}
