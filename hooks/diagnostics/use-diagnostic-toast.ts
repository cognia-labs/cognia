"use client"

import { useCallback } from "react"
import { useRouter } from "next/navigation"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import { actionI18nKey, type CogniaDiagnostic, type DiagnosticAction } from "@cognia/diagnostics"
import { loggers } from "@cognia/logging"

import {
  resolveDiagnosticActionHandler,
  type DiagnosticActionHandlers,
} from "@/components/error/diagnostic-actions"
import { toDiagnostic, type ToDiagnosticContext } from "@/lib/diagnostics/to-diagnostic"
import { toError, truncateInline } from "@/lib/error/serialize-error"

import {
  buildDefaultDiagnosticHandlers,
  type DefaultDiagnosticHandlerDeps,
} from "./use-default-diagnostic-handlers"

export interface DiagnosticToastOptions extends ToDiagnosticContext {
  /** Override the localized toast title (defaults to `diagnostics.code.<code>.label`). */
  title?: string
  /** Optional host retry callback wired to `retry` / `wait-and-retry`. */
  onRetry?: () => void
  /** Additional or overriding action handlers. */
  handlers?: DiagnosticActionHandlers
  /** Optional Sonner toast id for deduplication. */
  toastId?: string | number
  /** Test seam for default action deps. */
  deps?: Omit<DefaultDiagnosticHandlerDeps, "navigate">
}

const MAX_FALLBACK_MESSAGE_CHARS = 160

/**
 * Returns a callback that classifies any thrown error through `toDiagnostic`
 * and presents a localized, actionable Sonner toast:
 *   - Title from `diagnostics.code.<code>.label` (or caller's localized `title`)
 *   - Description from `diagnostics.code.<code>.hint` (never leaking raw
 *     multi-line technical stacks for known failure classes)
 *   - Primary clickable recovery button resolved from the diagnostic's ordered
 *     `actions` (Retry, Open Settings, View Logs, Restart Sidecar, etc.)
 */
export function useDiagnosticToast(): (
  err: unknown,
  options: DiagnosticToastOptions
) => CogniaDiagnostic {
  const t = useTranslations("diagnostics")
  const router = useRouter()

  return useCallback(
    (err: unknown, options: DiagnosticToastOptions): CogniaDiagnostic => {
      const diagnostic = toDiagnostic(err, {
        source: options.source,
        meta: options.meta,
        toolType: options.toolType,
        now: options.now,
        id: options.id,
      })

      loggers.ui.error(
        `[${diagnostic.source}] ${diagnostic.code}`,
        toError(err, diagnostic.message || diagnostic.code),
        diagnostic.meta as Record<string, unknown> | undefined
      )

      const labelKey = `code.${diagnostic.code}.label`
      const hintKey = `code.${diagnostic.code}.hint`
      const title = options.title ?? (t.has(labelKey) ? t(labelKey) : diagnostic.code)

      const hint = t.has(hintKey) ? t(hintKey).trim() : ""
      const description =
        diagnostic.code !== "unknown" && hint
          ? hint
          : diagnostic.message
            ? truncateInline(diagnostic.message, MAX_FALLBACK_MESSAGE_CHARS)
            : hint || undefined

      const overrides: DiagnosticActionHandlers = {
        ...(options.onRetry ? { retry: () => options.onRetry?.() } : {}),
        ...(options.handlers ?? {}),
      }
      const handlers = buildDefaultDiagnosticHandlers(
        diagnostic,
        { ...(options.deps ?? {}), navigate: (path) => router.push(path) },
        overrides
      )

      let primaryAction: DiagnosticAction | undefined
      let primaryHandler: ((action: DiagnosticAction) => void) | undefined
      for (const action of diagnostic.actions) {
        if (action.kind === "dismiss") continue
        const candidate = resolveDiagnosticActionHandler(handlers, action.kind)
        if (candidate) {
          primaryAction = action
          primaryHandler = candidate
          break
        }
      }

      const actionLabel = primaryAction
        ? primaryAction.kind === "wait-and-retry"
          ? t("action.waitAndRetry", {
              seconds: Math.max(1, Math.ceil(primaryAction.retryAfterMs / 1_000)),
            })
          : (() => {
              const key = `action.${actionI18nKey(primaryAction.kind)}`
              return t.has(key) ? t(key) : primaryAction.kind
            })()
        : undefined

      const toastFn =
        diagnostic.severity === "warning"
          ? toast.warning
          : diagnostic.severity === "info"
            ? toast.info
            : toast.error

      toastFn(title, {
        ...(options.toastId !== undefined ? { id: options.toastId } : {}),
        ...(description ? { description } : {}),
        ...(primaryAction && primaryHandler && actionLabel
          ? {
              action: {
                label: actionLabel,
                onClick: () => primaryHandler(primaryAction),
              },
            }
          : {}),
      })

      return diagnostic
    },
    [router, t]
  )
}
