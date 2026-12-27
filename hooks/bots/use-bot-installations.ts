"use client"

/**
 * Every Bot installed on this device, joined to whatever its definition
 * resolved to.
 *
 * Two reads and one non-Dexie dependency:
 *
 *  * `botInstallations` and the count of each one's dead letters are Dexie, so
 *    `useLiveQuery` keeps them current on its own.
 *  * A PLUGIN definition is not. It lives in the bot registry overlay, which
 *    `bots-bridge.ts` fills on enable and empties on disable, and a live query
 *    watching Dexie will never re-run for that. Disabling a plugin would leave
 *    its Bots on screen looking healthy until some unrelated row changed. The
 *    enabled-plugin key below is the dependency that makes the join honest.
 *
 * The resolution is deliberately not thrown away when it fails:
 * `resolveInstalledBot` answers `null` for a definition that is gone, and the
 * row model keeps that installation visible as an orphan rather than dropping
 * it. See `lib/bot/console/bot-rows.ts`.
 */

import { useBotHostRead } from "./use-bot-host-read"
import { useMemo } from "react"
import { useLiveQuery } from "dexie-react-hooks"

import {
  summarizeBotRows,
  type BotConsoleRow,
  type BotConsoleSummary,
} from "@/lib/bot/console/bot-rows"
import { loadBotRows } from "@/lib/bot/console/load-bot-rows"
import { usePluginStore } from "@/stores/plugin-runtime/plugin-store"
import type { Plugin } from "@cognia/plugin-contract/types/plugin/index"

/**
 * A stable string that changes exactly when the set of plugins contributing
 * definitions changes.
 *
 * Sorted so a load-order shuffle does not read as a change, and derived from
 * the status rather than the plugin count because a disable keeps the row and
 * only moves it out of `enabled`.
 */
export function enabledPluginKey(plugins: Record<string, Plugin>): string {
  return (
    Object.entries(plugins)
      .filter(([, plugin]) => plugin.status === "enabled")
      // The record key, not `plugin.id`: a `Plugin` carries its identity on its
      // manifest, and the store is already keyed by the same id.
      .map(([id]) => id)
      .sort()
      .join(",")
  )
}

export interface UseBotInstallationsResult {
  rows: BotConsoleRow[]
  summary: BotConsoleSummary
  /** True until the first read resolves. Distinct from "no Bots installed". */
  loading: boolean
  failed?: boolean
}

export function useBotInstallations(): UseBotInstallationsResult {
  const host = useBotHostRead<{ rows: BotConsoleRow[] }>("installations")
  const pluginKey = usePluginStore((state) => enabledPluginKey(state.plugins))

  const rows = useLiveQuery(() => loadBotRows(), [pluginKey])

  const available = host.remote ? host.data?.rows : rows
  const summary = useMemo(() => summarizeBotRows(available ?? []), [available])

  return {
    rows: available ?? [],
    failed: host.failed,
    summary,
    loading: host.remote ? host.loading : rows === undefined,
  }
}
