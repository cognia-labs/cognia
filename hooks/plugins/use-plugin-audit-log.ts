"use client"

/**
 * One page of the persisted plugin permission audit log, newest first, with
 * the total count for the same filter and the plugins and permissions the
 * log can be filtered by — Governance's audit view.
 *
 * A live query over `pluginAuditLog`, so new entries appear as the writer
 * flushes them. When the database cannot be read the page comes from the
 * guard's in-memory ring (`source: "memory"`), and the hook then follows the
 * guard's audit notifications instead.
 *
 * While a new filter or page size loads, the previous result stays on screen
 * with `loading: true`, so "Show more" never blanks the list it extends.
 */

import { useCallback, useEffect, useMemo, useState } from "react"
import { useLiveQuery } from "dexie-react-hooks"

import { getPermissionGuard } from "@/lib/plugin/security/permission-guard"
import {
  countPluginAuditLog,
  exportPluginAuditLog,
  queryPluginAuditFacets,
  queryPluginAuditLog,
  type PluginAuditExport,
  type PluginAuditLogQuery,
  type PluginAuditLogRow,
} from "@/lib/plugin/security/audit-log-store"

export interface UsePluginAuditLogResult {
  entries: PluginAuditLogRow[]
  /** Matching entries across every page. */
  total: number
  source: "database" | "memory"
  /** Every plugin the log has an entry for, whatever the filter. */
  pluginIds: string[]
  /** Every permission the log has an entry for, whatever the filter. */
  permissions: string[]
  /** The query has not settled; what is shown is the previous result. */
  loading: boolean
  /** Every entry matching the filter (ignoring paging) as a CSV or JSON file, and what it covers. */
  exportAs: (format: "csv" | "json") => Promise<PluginAuditExport>
}

interface Loaded {
  key: string
  entries: PluginAuditLogRow[]
  total: number
  source: "database" | "memory"
  pluginIds: string[]
  permissions: string[]
}

export function usePluginAuditLog(query: PluginAuditLogQuery): UsePluginAuditLogResult {
  const { pluginId, permission, action, allowed, since, until, limit, offset } = query
  const key = JSON.stringify([pluginId, permission, action, allowed, since, until, limit, offset])
  const [memoryRevision, setMemoryRevision] = useState(0)

  const loaded = useLiveQuery(async (): Promise<Loaded> => {
    const filter = { pluginId, permission, action, allowed, since, until }
    const [page, count, facets] = await Promise.all([
      queryPluginAuditLog({ ...filter, limit, offset }),
      countPluginAuditLog(filter),
      queryPluginAuditFacets(),
    ])
    return {
      key,
      entries: page.entries,
      total: count.total,
      source: [page, count, facets].some((part) => part.source === "memory")
        ? "memory"
        : "database",
      pluginIds: facets.pluginIds,
      permissions: facets.permissions,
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

  return useMemo(
    () => ({
      // `useLiveQuery` keeps its last result while the new query runs.
      entries: loaded?.entries ?? [],
      total: loaded?.total ?? 0,
      source: loaded?.source ?? "database",
      pluginIds: loaded?.pluginIds ?? [],
      permissions: loaded?.permissions ?? [],
      loading: loaded?.key !== key,
      exportAs,
    }),
    [loaded, key, exportAs]
  )
}
