"use client"

/** The persistent processes of the active account (ADR-0277), for a view. */

import { useEffect, useMemo, useState } from "react"
import { useLocale, useTranslations } from "next-intl"

import type { PersistentProcessReason } from "@cognia/plugin-contract/types/plugin/index"
import { resolvePluginI18nText } from "@/lib/plugin/i18n/config-schema-text"
import {
  isLiveProcessState,
  processFailureReason,
  type PersistentProcessRecord,
} from "@/lib/plugin/persistent-processes/client"
import {
  refreshPersistentProcesses,
  usePersistentProcessStore,
} from "@/lib/plugin/persistent-processes/store"
import { usePluginStore } from "@/stores/plugin-runtime/plugin-store"

/** Running ones first, then the latest start first. */
export function usePersistentProcesses(): PersistentProcessRecord[] {
  const records = usePersistentProcessStore((state) => state.records)
  useEffect(() => {
    void refreshPersistentProcesses().catch(() => undefined)
  }, [])
  return useMemo(
    () =>
      Object.values(records).sort(
        (a, b) =>
          Number(isLiveProcessState(b.state)) - Number(isLiveProcessState(a.state)) ||
          b.startedAt - a.startedAt
      ),
    [records]
  )
}

/** One instance. `loaded` tells a missing one from one not read yet. */
export function usePersistentProcess(instanceId: string): {
  record: PersistentProcessRecord | undefined
  loaded: boolean
} {
  const record = usePersistentProcessStore((state) => state.records[instanceId])
  const [loaded, setLoaded] = useState(false)
  useEffect(() => {
    let over = false
    void refreshPersistentProcesses()
      .catch(() => undefined)
      .then(() => {
        if (!over) setLoaded(true)
      })
    return () => {
      over = true
    }
  }, [])
  return { record, loaded }
}

/** The name of a declared process in the user's language. */
export function useProcessLabel(pluginId: string, declarationId: string, fallback: string): string {
  const locale = useLocale()
  const manifest = usePluginStore((state) => state.plugins[pluginId]?.manifest)
  const def = manifest?.persistentProcesses?.find(({ id }) => id === declarationId)
  if (!def) return fallback
  return resolvePluginI18nText(def.label, def.labelKey, manifest?.i18n, locale) || fallback
}

/** The text of a reason, and of an error that may carry one. */
export function useProcessReasonText(): {
  reason: (reason: PersistentProcessReason) => string
  error: (error: unknown) => string
} {
  const t = useTranslations("plugins.persistentProcesses.reasons")
  return useMemo(() => {
    // A newer Host may know a reason that this build has no text for.
    const reason = (value: PersistentProcessReason) => (t.has(value) ? t(value) : value)
    return {
      reason,
      error: (error) => {
        const why = processFailureReason(error)
        if (why) return reason(why)
        return error instanceof Error ? error.message : String(error)
      },
    }
  }, [t])
}
