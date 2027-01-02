"use client"

/**
 * The tool inventory for one configured MCP server, plus the action that
 * refreshes it.
 *
 * Reads the capability cache (`mcpCapabilityCache`) rather than talking to the
 * server on every render: discovery costs a process spawn or a network round
 * trip, and the settings panel wants to render a switch per tool immediately.
 * Expired rows are still shown — an expiry means "re-discover before
 * connecting", not "forget the tool names", and hiding them would silently
 * empty the tool list (and un-expand every glob deny rule) ten minutes after a
 * successful test.
 *
 * `discover()` is the per-server test (`testMcpServer`), so one refresh feeds
 * the switches, the deny-rule expansion, and the paired-client mirror alike.
 */

import { useCallback, useMemo, useState } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import { useTranslations } from "next-intl"

import { getDb } from "@/lib/db/schema"
import { isTauri } from "@/lib/tauri"
import { loggers } from "@cognia/logging"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import type { ManagedMcpHold } from "@/lib/external-services/suspension"
import { testMcpServer } from "@/lib/mcp/discovery"
import type {
  McpCapabilityCacheRow,
  McpServer,
  McpToolAnnotations,
} from "@cognia/agent-config-types"

export interface McpToolInfo {
  name: string
  description?: string
  annotations?: McpToolAnnotations
}

export type McpResourceInfo = McpCapabilityCacheRow["resources"][number]
export type McpPromptInfo = McpCapabilityCacheRow["prompts"][number]

export interface UseMcpServerTools {
  tools: McpToolInfo[]
  resources: McpResourceInfo[]
  prompts: McpPromptInfo[]
  resourceCount: number
  promptCount: number
  /** Epoch ms of the discovery these tools came from, or null if never run. */
  discoveredAt: number | null
  /** True while the capability cache query is still resolving. */
  loading: boolean
  discovering: boolean
  /** Last discovery failure, cleared on the next successful run. */
  error: string | null
  /** Re-run discovery through the sidecar. Desktop-only; no-ops elsewhere. */
  discover: () => Promise<void>
  /** Whether `discover` can do anything on this host. */
  canDiscover: boolean
  /** Why a managed server is not being used; it is not asked either. */
  hold?: ManagedMcpHold
}

const NO_TOOLS: McpToolInfo[] = []
const NO_RESOURCES: McpResourceInfo[] = []
const NO_PROMPTS: McpPromptInfo[] = []

function freshest(rows: McpCapabilityCacheRow[]): McpCapabilityCacheRow | null {
  if (rows.length === 0) return null
  return rows.reduce((best, row) => (row.updatedAt > best.updatedAt ? row : best))
}

export function useMcpServerTools(
  server: McpServer | undefined,
  hold?: ManagedMcpHold
): UseMcpServerTools {
  const tReason = useTranslations("mcp.hold.reason")
  const serverId = server?.id
  const [discoveringFor, setDiscoveringFor] = useState<string | null>(null)
  const [errorState, setErrorState] = useState<{ serverId: string; message: string } | null>(null)
  const discovering = Boolean(serverId && discoveringFor === serverId)
  const error = serverId && errorState?.serverId === serverId ? errorState.message : null

  const rows = useLiveQuery<McpCapabilityCacheRow[]>(
    () =>
      serverId
        ? getDb().mcpCapabilityCache.where("serverId").equals(serverId).toArray()
        : Promise.resolve([]),
    [serverId]
  )

  const row = useMemo(() => freshest(rows ?? []), [rows])

  const tools = useMemo(
    () =>
      row
        ? [...row.tools]
            .map((tool) => ({
              name: tool.name,
              description: tool.description,
              ...(tool.annotations ? { annotations: tool.annotations } : {}),
            }))
            .sort((a, b) => a.name.localeCompare(b.name))
        : NO_TOOLS,
    [row]
  )

  const resources = useMemo(
    () =>
      row && row.resources.length > 0
        ? [...row.resources].sort((a, b) => (a.name ?? a.uri).localeCompare(b.name ?? b.uri))
        : NO_RESOURCES,
    [row]
  )

  const prompts = useMemo(
    () =>
      row && row.prompts.length > 0
        ? [...row.prompts].sort((a, b) => a.name.localeCompare(b.name))
        : NO_PROMPTS,
    [row]
  )

  const discover = useCallback(async () => {
    if (!server || hold || !isTauri()) return
    const targetId = server.id
    setDiscoveringFor(targetId)
    try {
      const result = await testMcpServer(server, {
        credentialContext: { localAuthorization: LOCAL_PERSON_RUN },
      })
      if (!result.ok) {
        setErrorState({
          serverId: targetId,
          message: result.refusal ? tReason(result.refusal) : (result.error ?? "discovery failed"),
        })
        return
      }
      setErrorState((prev) => (prev?.serverId === targetId ? null : prev))
      loggers.mcp.info("settings.toolsDiscovered", {
        id: server.id,
        count: result.tools.length,
      })
    } catch (err) {
      setErrorState({
        serverId: targetId,
        message: err instanceof Error ? err.message : String(err),
      })
      loggers.mcp.error("settings.toolsDiscoveryFailed", err, { id: server.id })
    } finally {
      setDiscoveringFor((prev) => (prev === targetId ? null : prev))
    }
  }, [server, hold, tReason])

  return {
    tools,
    resources,
    prompts,
    resourceCount: resources.length,
    promptCount: prompts.length,
    discoveredAt: row?.updatedAt ?? null,
    loading: rows === undefined,
    discovering,
    error,
    discover,
    canDiscover: Boolean(server) && !hold && isTauri(),
    hold,
  }
}
