"use client"

import { Badge } from "@/components/ui/badge"
import type { LiveVoiceErrorCode } from "@/lib/voice/live/reducer"
import type {
  LiveVoiceMetrics,
  LiveVoiceTransparencyInfo,
  LiveVoiceUsageSummary,
} from "@/lib/voice/live/usage"

export type LiveVoiceTranslate = (key: string, values?: Record<string, string | number>) => string

const FALLBACK_REASON_KEYS: Record<LiveVoiceErrorCode, string> = {
  "device-permission": "errors.codes.devicePermission",
  "device-unavailable": "errors.codes.deviceUnavailable",
  authentication: "errors.codes.authentication",
  "rate-limit": "errors.codes.rateLimit",
  "connection-timeout": "errors.codes.connectionTimeout",
  network: "errors.codes.network",
  "session-expired": "errors.codes.sessionExpired",
  "provider-error": "errors.codes.provider",
}

export interface LiveVoiceTransparencyBarProps {
  transparency: LiveVoiceTransparencyInfo | null
  metrics?: LiveVoiceMetrics
  usage?: LiveVoiceUsageSummary
  t: LiveVoiceTranslate
}

function formatFallbackReasons(reasons: readonly string[], t: LiveVoiceTranslate): string {
  return reasons
    .map((code) => {
      const key = FALLBACK_REASON_KEYS[code as LiveVoiceErrorCode]
      return key ? t(key) : code
    })
    .join("; ")
}

export function LiveVoiceTransparencyBar({
  transparency,
  metrics,
  usage,
  t,
}: LiveVoiceTransparencyBarProps) {
  if (!transparency) return null

  const formattedReasons = transparency.fallback?.reasons.length
    ? formatFallbackReasons(transparency.fallback.reasons, t)
    : ""

  return (
    <>
      <div
        className="flex flex-wrap items-center gap-1.5 pt-1"
        data-testid="live-voice-transparency"
      >
        {transparency.preCall && (
          <Badge className="text-[10px]" variant="outline">
            {t("transparency.preCallBadge")}
          </Badge>
        )}
        <Badge className="text-[10px]" variant="secondary">
          {t("transparency.providerModel", {
            provider: transparency.provider,
            model: transparency.modelOrResource,
          })}
        </Badge>
        <Badge className="text-[10px]" variant="outline">
          {transparency.region === "cn"
            ? t("transparency.regionCn")
            : t("transparency.regionGlobal")}
        </Badge>
        <Badge className="text-[10px]" variant="outline">
          {transparency.transport === "native"
            ? t("transparency.transportNative")
            : t("transparency.transportBrowser")}
        </Badge>
        <Badge className="text-[10px]" variant="outline">
          {transparency.supportsTools
            ? transparency.preCall
              ? t("transparency.toolsCapable")
              : t("transparency.toolsAvailable", { count: transparency.toolCount })
            : transparency.handsOver
              ? t("transparency.handsOver")
              : t("transparency.conversationOnly")}
        </Badge>
        {metrics?.connectDurationMs !== undefined && (
          <Badge className="text-[10px]" variant="outline">
            {t("transparency.connectMs", { ms: metrics.connectDurationMs })}
          </Badge>
        )}
        {metrics?.lastFirstAudioMs !== undefined && (
          <Badge className="text-[10px]" variant="outline">
            {t("transparency.firstAudioMs", { ms: metrics.lastFirstAudioMs })}
          </Badge>
        )}
        {metrics?.lastAudibleFirstAudioMs !== undefined && (
          <Badge className="text-[10px]" variant="outline">
            {t("transparency.audibleAudioMs", { ms: metrics.lastAudibleFirstAudioMs })}
          </Badge>
        )}
        {(metrics?.interruptionCount ?? 0) > 0 && (
          <Badge className="text-[10px]" variant="outline">
            {t("transparency.interruptions", { count: metrics!.interruptionCount })}
          </Badge>
        )}
        {(metrics?.falseInterruptionCount ?? 0) > 0 && (
          <Badge className="text-[10px]" variant="outline">
            {t("transparency.falseInterruptions", { count: metrics!.falseInterruptionCount })}
          </Badge>
        )}
        {(metrics?.reconnectCount ?? 0) > 0 && (
          <Badge className="text-[10px]" variant="outline">
            {t("transparency.reconnects", { count: metrics!.reconnectCount })}
          </Badge>
        )}
        {usage?.hasData && (
          <Badge className="text-[10px]" variant="outline">
            {usage.inputTokens + usage.outputTokens > 0
              ? t("transparency.usageTokens", {
                  input: usage.inputTokens,
                  output: usage.outputTokens,
                })
              : t("transparency.usageSeconds", { seconds: Math.round(usage.seconds) })}
          </Badge>
        )}
      </div>
      {transparency.fallback && (
        <p className="text-xs text-muted-foreground" data-testid="live-voice-fallback-notice">
          {formattedReasons
            ? t("transparency.fallbackNoticeWithReasons", {
                from: transparency.fallback.fromProviders.join(", "),
                to: transparency.provider,
                reasons: formattedReasons,
              })
            : t("transparency.fallbackNotice", {
                from: transparency.fallback.fromProviders.join(", "),
                to: transparency.provider,
              })}
        </p>
      )}
    </>
  )
}
