"use client"

/**
 * One page of the persisted plugin permission audit log, newest first, with
 * the total count for the same filter — Governance's audit view.
 *
 * A live query over `pluginAuditLog`, so new entries appear as the writer
 * flushes them. When the database cannot be read the page comes from the
 * guard's in-memory ring (`source: "memory"`), and the hook then follows the
 * guard's audit notifications instead.
 */

import { useCallback, useEffect, useMemo, useState } from "react"
import { useLiveQuery } from "dexie-react-hooks"

import { getPermissionGuard } from "@/lib/plugin/security/permission-guard"
import {
  countPluginAuditLog,
  exportPluginAuditLog,
  queryPluginAuditLog,
  type PluginAuditLogQuery,
  type PluginAuditLogRow,
} from "@/lib/plugin/security/audit-log-store"

export interface UsePluginAuditLogResult {
  entries: PluginAuditLogRow[]
  /** Matching entries across every page. */
  total: number
  source: "database" | "memory"
  loading: boolean
  /** Every entry matching the filter (ignoring paging) as CSV or JSON text. */
  exportAs: (format: "csv" | "json") => Promise<string>
}

interface Loaded {
  key: string
  entries: PluginAuditLogRow[]
  total: number
  source: "database" | "memory"
}

export function usePluginAuditLog(query: PluginAuditLogQuery): UsePluginAuditLogResult {
  const { pluginId, permission, action, allowed, since, until, limit, offset } = query
  const key = JSON.stringify([pluginId, permission, action, allowed, since, until, limit, offset])
  const [memoryRevision, setMemoryRevision] = useState(0)

  const loaded = useLiveQuery(async (): Promise<Loaded> => {
    const filter = { pluginId, permission, action, allowed, since, until }
    const [page, count] = await Promise.all([
      queryPluginAuditLog({ ...filter, limit, offset }),
      countPluginAuditLog(filter),
    ])
    return {
      key,
      entries: page.entries,
      total: count.total,
      source: page.source === "memory" || count.source === "memory" ? "memory" : "database",
    }
  }, [key, memoryRevision])

  const fromMemory = loaded?.source === "memory"
  useEffect(() => {
    if (!fromMemory) return
    return getPermissionGuard().subscribeAuditLog(() => setMemoryRevision((value) => value + 1))
  }, [fromMemory])

  const exportAs = useCallback(
    (format: "csv" | "json") =>
      exportPluginAuditLog({ pluginId, permission, action, allowed, since, until }, format),
    [pluginId, permission, action, allowed, since, until]
  )

  return useMemo(() => {
    const current = loaded && loaded.key === key ? loaded : null
    return {
      entries: current?.entries ?? [],
      total: current?.total ?? 0,
      source: current?.source ?? "database",
      loading: current === null,
      exportAs,
    }
  }, [loaded, key, exportAs])
}
