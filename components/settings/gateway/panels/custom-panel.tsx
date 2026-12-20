"use client"

/**
 * Settings → Gateway → Custom — the whole `GatewayConfig` as one validated
 * JSON/YAML document, paired with a live field-by-field diff against the saved
 * config and a pre-apply bind-time restart impact warning.
 */

import { useCallback, useDeferredValue, useMemo, useState } from "react"
import { useFormatter, useTranslations } from "next-intl"
import { FileSlidersIcon, RotateCwIcon } from "lucide-react"

import { StructuredConfigEditor } from "@/components/common/structured-config-editor"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { parseStructuredConfig, type StructuredConfigFormat } from "@/lib/config/structured-config"
import { parseGatewayConfig } from "@/lib/gateway/config-schema"
import { CHAT_CODE_BLOCK_THEMES } from "@/lib/shiki/chat-code-themes"
import {
  GATEWAY_BIND_TIME_FIELDS,
  type GatewayBindTimeField,
  type GatewayConfig,
} from "@/types/gateway"

import { BIND_TIME_FIELD_NAME_KEYS } from "../components/restart-banner"
import type { GatewayPanelContext } from "../gateway-section"
import { GatewayPanelSection } from "../shared/panel-section"

const BIND_TIME_FIELD_SET: ReadonlySet<string> = new Set(GATEWAY_BIND_TIME_FIELDS)

interface ConfigFieldDiff {
  key: string
  oldValue: unknown
  newValue: unknown
  isBindTime: boolean
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key]
      if (entry !== undefined) out[key] = canonicalize(entry)
    }
    return out
  }
  return value
}

function normalizedFieldValue(key: string, value: unknown): unknown {
  // Both `null` and `undefined` represent Rust `Option::None` (inherit idle timeout).
  if (key === "streamHeaderTimeoutSecs" && value == null) return undefined
  // Empty `bridgeModels: {}` is equivalent to `undefined`.
  if (key === "bridgeModels") {
    const canon = canonicalize(value)
    if (!canon || (typeof canon === "object" && Object.keys(canon).length === 0)) return undefined
    return canon
  }
  return canonicalize(value)
}

function formatCompactValue(value: unknown, unsetLabel: string): string {
  if (value === undefined) return unsetLabel
  const text = JSON.stringify(value)
  return text.length > 36 ? `${text.slice(0, 33)}…` : text
}

export function GatewayCustomPanel({ ctx }: { ctx: GatewayPanelContext }) {
  const t = useTranslations("settings.gateway")
  const format = useFormatter()
  const [draftState, setDraftState] = useState<{
    source: string
    format: StructuredConfigFormat
  } | null>(null)
  // Defer live JSON/YAML parsing and Zod validation so rapid typing stays
  // responsive without blocking keystrokes on the main thread.
  const deferredDraft = useDeferredValue(draftState)

  const handleDraftChange = useCallback((source: string, fmt: StructuredConfigFormat) => {
    setDraftState({ source, format: fmt })
  }, [])

  const analysis = useMemo(() => {
    if (!deferredDraft) {
      return {
        parseState: "unchanged" as const,
        diffs: [] as ConfigFieldDiff[],
        bindDiffFields: [] as GatewayBindTimeField[],
        parsedEnabled: ctx.config.enabled,
      }
    }
    try {
      const parsed = parseStructuredConfig<GatewayConfig>(
        deferredDraft.source,
        deferredDraft.format,
        parseGatewayConfig
      )
      const allKeys = [...new Set([...Object.keys(ctx.config), ...Object.keys(parsed)])]
      const changed: ConfigFieldDiff[] = []
      const bindChanged: GatewayBindTimeField[] = []
      for (const key of allKeys) {
        const oldNorm = normalizedFieldValue(key, ctx.config[key as keyof GatewayConfig])
        const newNorm = normalizedFieldValue(key, parsed[key as keyof GatewayConfig])
        if (JSON.stringify(oldNorm) !== JSON.stringify(newNorm)) {
          const isBindTime = BIND_TIME_FIELD_SET.has(key)
          changed.push({ key, oldValue: oldNorm, newValue: newNorm, isBindTime })
          if (isBindTime) bindChanged.push(key as GatewayBindTimeField)
        }
      }
      return {
        parseState: changed.length > 0 ? ("changed" as const) : ("unchanged" as const),
        diffs: changed,
        bindDiffFields: bindChanged,
        parsedEnabled: parsed.enabled,
      }
    } catch {
      return {
        parseState: "invalid" as const,
        diffs: [] as ConfigFieldDiff[],
        bindDiffFields: [] as GatewayBindTimeField[],
        parsedEnabled: ctx.config.enabled,
      }
    }
  }, [ctx.config, deferredDraft])

  const showRestartWarning =
    Boolean(ctx.status?.running) && analysis.parsedEnabled && analysis.bindDiffFields.length > 0

  return (
    <GatewayPanelSection
      icon={<FileSlidersIcon className="size-4" />}
      title={t("customHeading")}
      description={t("customHelp")}
      badge={
        analysis.parseState === "invalid"
          ? undefined
          : analysis.diffs.length > 0
            ? t("customDiffSummary", { count: analysis.diffs.length })
            : t("customNoDiff")
      }
      badgeVariant={analysis.diffs.length > 0 ? "default" : "outline"}
    >
      {analysis.diffs.length > 0 ? (
        <div
          className="flex flex-col gap-1.5 rounded-md border bg-muted/35 p-2.5 font-mono text-[11px]"
          data-testid="gateway-custom-field-diffs"
        >
          {analysis.diffs.map((diff) => (
            <div key={diff.key} className="flex flex-wrap items-center justify-between gap-2">
              <span className="min-w-0 truncate">
                <strong className="font-semibold text-foreground">{diff.key}</strong>:{" "}
                <span className="text-muted-foreground line-through">
                  {formatCompactValue(diff.oldValue, t("customUnset"))}
                </span>{" "}
                <span aria-hidden>→</span>{" "}
                <span className="font-medium text-warning-ink">
                  {formatCompactValue(diff.newValue, t("customUnset"))}
                </span>
              </span>
              <Badge
                variant={diff.isBindTime ? "warning" : "secondary"}
                className="font-sans text-[10px]"
              >
                {t(diff.isBindTime ? "restartPendingBadge" : "liveBadge")}
              </Badge>
            </div>
          ))}
        </div>
      ) : null}

      {showRestartWarning ? (
        <Alert data-testid="gateway-custom-restart-warning">
          <RotateCwIcon />
          <AlertDescription>
            {t("customRestartWarn", {
              count: analysis.bindDiffFields.length,
              fields: format.list(
                analysis.bindDiffFields.map((field) => t(BIND_TIME_FIELD_NAME_KEYS[field])),
                { type: "conjunction" }
              ),
            })}
          </AlertDescription>
        </Alert>
      ) : null}

      <StructuredConfigEditor
        value={ctx.config}
        validate={parseGatewayConfig}
        onApply={ctx.replace}
        onDraftChange={handleDraftChange}
        filename="cognia-gateway"
        codeThemes={CHAT_CODE_BLOCK_THEMES}
      />
    </GatewayPanelSection>
  )
}
