"use client"

import { useState } from "react"
import { Plug, RefreshCw, ShieldCheck } from "lucide-react"
import { usePluginTranslations } from "@cognia/plugin-sdk/api/i18n"
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Separator,
} from "@cognia/plugin-ui"
import { PLUGIN_ID } from "../env"
import type { BotConnectionSummary } from "../feishu-connection"
import { PROVIDER_CAPABILITIES } from "../providers"
import type { MeetingRuntime } from "../runtime"
import { CapabilityBadge } from "./status-badges"

interface ConnectionPanelProps {
  runtime: MeetingRuntime
  connections: readonly BotConnectionSummary[]
  loading: boolean
  error: string | null
  onRefresh: () => Promise<void>
}

export function ConnectionPanel({
  runtime,
  connections,
  loading,
  error,
  onRefresh,
}: ConnectionPanelProps) {
  const t = usePluginTranslations(PLUGIN_ID)
  const [connecting, setConnecting] = useState(false)
  const [connectError, setConnectError] = useState<string | null>(null)

  const handleConnect = async () => {
    setConnecting(true)
    setConnectError(null)
    try {
      await runtime.connectFeishuBot()
      await onRefresh()
    } catch (err) {
      setConnectError(err instanceof Error ? err.message : String(err))
    } finally {
      setConnecting(false)
    }
  }

  return (
    <div className="flex flex-col gap-3">
      <Card className="shadow-none">
        <CardHeader className="p-3 pb-2">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0 flex-1">
              <CardTitle className="text-xs font-semibold">{t("connections.title")}</CardTitle>
              <CardDescription className="mt-0.5 text-[11px]">
                {t("connections.description")}
              </CardDescription>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 gap-1 px-2 text-[11px]"
                onClick={() => void onRefresh()}
                disabled={loading}
              >
                <RefreshCw
                  className={loading ? "size-3 animate-spin" : "size-3"}
                  aria-hidden="true"
                />
                {t("actions.refresh")}
              </Button>
              <Button
                type="button"
                size="sm"
                className="h-7 gap-1 px-2 text-[11px]"
                onClick={() => void handleConnect()}
                disabled={connecting}
              >
                <Plug className="size-3" aria-hidden="true" />
                {connecting ? t("connections.connecting") : t("connections.connectBot")}
              </Button>
            </div>
          </div>
        </CardHeader>
        <CardContent className="flex flex-col gap-2 p-3 pt-0">
          {(error || connectError) && (
            <Alert variant="destructive">
              <AlertTitle className="text-xs">{t("errors.title")}</AlertTitle>
              <AlertDescription className="text-xs">{connectError ?? error}</AlertDescription>
            </Alert>
          )}

          {connections.length === 0 ? (
            <div className="rounded-md border border-dashed p-3 text-xs text-muted-foreground">
              {t("connections.empty")}
            </div>
          ) : (
            <div className="flex flex-col gap-2">
              {connections.map((conn) => (
                <div
                  key={conn.ref}
                  className="flex flex-col gap-1.5 rounded-md border p-2.5 text-xs"
                >
                  <div className="flex flex-wrap items-center justify-between gap-1.5">
                    <span className="truncate font-medium">
                      {conn.botDisplayName ?? conn.accountLabel}
                    </span>
                    <div className="flex items-center gap-1">
                      <Badge variant="outline" className="text-[10px]">
                        bot
                      </Badge>
                      <Badge
                        variant={conn.status === "connected" ? "default" : "destructive"}
                        className="text-[10px]"
                      >
                        {conn.status}
                      </Badge>
                    </div>
                  </div>
                  <p className="truncate text-[11px] text-muted-foreground">
                    {conn.tenantLabel ? `${conn.tenantLabel} · ` : ""}
                    {conn.issuer.replace("https://", "")} · rev {conn.revision}
                  </p>
                  <div className="flex items-center gap-1 text-[10px] text-muted-foreground">
                    <ShieldCheck className="size-3 shrink-0" aria-hidden="true" />
                    <span className="truncate">{t("connections.isolatedGrant")}</span>
                  </div>
                </div>
              ))}
            </div>
          )}

          <p className="text-[11px] text-muted-foreground">{t("connections.scopeNotice")}</p>
        </CardContent>
      </Card>

      <Separator />

      {/* P0-1: Responsive platform capability cards instead of wide 5-column table */}
      <Card className="shadow-none">
        <CardHeader className="p-3 pb-2">
          <CardTitle className="text-xs font-semibold">{t("capabilities.title")}</CardTitle>
          <CardDescription className="text-[11px]">{t("capabilities.description")}</CardDescription>
        </CardHeader>
        <CardContent className="p-3 pt-0">
          <div className="grid grid-cols-1 gap-2 @md:grid-cols-2">
            {PROVIDER_CAPABILITIES.map((cap) => (
              <div
                key={cap.provider}
                className="flex flex-col gap-1.5 rounded-md border bg-muted/20 p-2.5 text-xs"
              >
                <span className="font-medium">{t(cap.labelKey)}</span>
                <dl className="grid grid-cols-2 gap-x-2 gap-y-1 text-[11px]">
                  <div className="flex items-center justify-between gap-1">
                    <dt className="truncate text-muted-foreground">{t("capabilities.col.bot")}</dt>
                    <dd>
                      <CapabilityBadge support={cap.joinParticipant} />
                    </dd>
                  </div>
                  <div className="flex items-center justify-between gap-1">
                    <dt className="truncate text-muted-foreground">
                      {t("capabilities.col.transcript")}
                    </dt>
                    <dd>
                      <CapabilityBadge support={cap.receiveTranscript} />
                    </dd>
                  </div>
                  <div className="flex items-center justify-between gap-1">
                    <dt className="truncate text-muted-foreground">
                      {t("capabilities.col.personal")}
                    </dt>
                    <dd>
                      <CapabilityBadge support={cap.personalEntry} />
                    </dd>
                  </div>
                  <div className="flex items-center justify-between gap-1">
                    <dt className="truncate text-muted-foreground">
                      {t("capabilities.col.audio")}
                    </dt>
                    <dd>
                      <CapabilityBadge support={cap.sendAudio} />
                    </dd>
                  </div>
                </dl>
              </div>
            ))}
          </div>
        </CardContent>
      </Card>
    </div>
  )
}
