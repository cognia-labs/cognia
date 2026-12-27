"use client"

import type { ComponentProps } from "react"
import { useTranslations } from "next-intl"
import { GlobeIcon } from "lucide-react"

import type { PersistentProcessState } from "@cognia/plugin-contract/types/plugin/index"
import { Badge } from "@/components/ui/badge"
import type { PersistentProcessRecord } from "@/lib/plugin/persistent-processes/client"

const VARIANTS: Record<PersistentProcessState, ComponentProps<typeof Badge>["variant"]> = {
  starting: "secondary",
  ready: "success",
  unhealthy: "warning",
  stopping: "secondary",
  stopped: "outline",
  exited: "outline",
  failed: "destructive",
}

export function ProcessStateBadge({ state }: { state: PersistentProcessState }) {
  const t = useTranslations("plugins.persistentProcesses.states")
  return (
    <Badge variant={VARIANTS[state]} data-state={state} data-testid="process-state">
      {t(state)}
    </Badge>
  )
}

/** Always shown while other devices can reach the process. */
export function ProcessExposureBadge({ record }: { record: PersistentProcessRecord }) {
  const t = useTranslations("plugins.persistentProcesses.exposure")
  if (record.rules.exposure !== "network") return null
  return (
    <Badge variant="warning" title={t("hint")} data-testid="process-exposed">
      <GlobeIcon aria-hidden />
      {t("network")}
    </Badge>
  )
}
