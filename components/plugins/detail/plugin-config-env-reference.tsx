"use client"

// What a `$ENV:NAME` config value does right now, under the field that holds
// it (ADR-0271 §7). A reference resolves only where the person typed it, only
// on a runtime that can read Cognia's own environment, and never shows the
// value: the line says whether the variable is set, never what it holds.
//
// A reference the person did not type (a plugin wrote it, an imported cogset
// carried it) stays a literal until approved, so the line offers that
// approval. A reference typed into the form but not saved yet is approved by
// the save itself, so it only says so.
//
// The settings form provides the context; outside it (the pre-install dialog,
// project resources) there is no installed plugin to resolve for, and the
// line renders nothing.

import { createContext, useContext } from "react"
import { useTranslations } from "next-intl"
import { CheckCircle2Icon, CircleDashedIcon, TriangleAlertIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { usePluginConfigValueDescription } from "@/hooks/plugins/use-plugin-config-value-description"
import {
  getPluginConfigValueAt,
  parsePluginConfigEnvReference,
} from "@/lib/plugin/core/config-references"
import { cn } from "@/lib/utils"

export interface ConfigEnvReferenceContextValue {
  pluginId: string
  /** The saved config of the scope on screen (secret fields as their stand-ins). */
  saved: Record<string, unknown>
  /** Approve the saved reference at `path`; rejects with a `PluginSettingsError`. */
  approve: (path: string[]) => Promise<void>
  /** The path being approved, joined with ".". */
  approvingPath: string | null
  /** Approval writes; false on a read-only scope. */
  canApprove: boolean
}

export const ConfigEnvReferenceContext = createContext<ConfigEnvReferenceContextValue | null>(null)

export interface PluginConfigEnvReferenceStatusProps {
  path: readonly string[]
  value: unknown
  className?: string
}

/** The status line for the value at `path`; nothing when it is not a reference. */
export function PluginConfigEnvReferenceStatus({
  path,
  value,
  className,
}: PluginConfigEnvReferenceStatusProps) {
  const context = useContext(ConfigEnvReferenceContext)
  if (!context || parsePluginConfigEnvReference(value) === null) return null
  return <EnvReferenceStatus context={context} path={path} value={value} className={className} />
}

type Tone = "ok" | "warn" | "muted"

function EnvReferenceStatus({
  context,
  path,
  value,
  className,
}: PluginConfigEnvReferenceStatusProps & { context: ConfigEnvReferenceContextValue }) {
  const t = useTranslations("plugins.configForm.env")
  const description = usePluginConfigValueDescription(context.pluginId, [...path], value)
  const name = description.envName ?? parsePluginConfigEnvReference(value) ?? ""
  const unsaved = getPluginConfigValueAt(context.saved, path) !== value
  const pathKey = path.join(".")

  let tone: Tone = "muted"
  let text: string
  let hint: string | null = null
  let approvable = false
  if (description.reason === "unsupported") {
    tone = "warn"
    text = t("unsupported", { name })
  } else if (unsaved) {
    text = t("afterSave", { name })
  } else if (description.resolved) {
    tone = "ok"
    text = t("resolved", { name })
  } else if (description.reason === "unset") {
    tone = "warn"
    text = t("unset", { name })
    hint = t("unsetHint")
  } else if (description.reason === "unavailable") {
    tone = "warn"
    text = t("unavailable", { name })
  } else if (description.reason === "not-approved") {
    tone = "warn"
    text = t("notApproved", { name })
    approvable = context.canApprove
  } else {
    text = t("pending", { name })
  }

  const Icon = tone === "ok" ? CheckCircle2Icon : tone === "warn" ? TriangleAlertIcon : CircleDashedIcon
  return (
    <div
      className={cn("flex min-w-0 flex-wrap items-start gap-x-2 gap-y-1 text-[11px]", className)}
      data-slot="config-env-status"
      data-state={description.resolved ? "resolved" : (description.reason ?? "pending")}
    >
      <p
        className={cn(
          "flex min-w-0 flex-1 items-start gap-1.5",
          tone === "ok" && "text-success-ink",
          tone === "warn" && "text-warning-ink",
          tone === "muted" && "text-muted-foreground"
        )}
        role="status"
      >
        <Icon className="mt-px size-3.5 shrink-0" aria-hidden="true" />
        <span className="min-w-0 break-words">
          {text}
          {hint ? <span className="block text-muted-foreground">{hint}</span> : null}
        </span>
      </p>
      {approvable ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-6 px-2 text-[11px] pointer-coarse:h-10"
          disabled={context.approvingPath !== null}
          onClick={() => void context.approve([...path])}
          data-testid={`config-env-approve-${pathKey}`}
        >
          {context.approvingPath === pathKey ? t("approving") : t("approve", { name })}
        </Button>
      ) : null}
    </div>
  )
}
