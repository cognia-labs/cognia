"use client"

/**
 * Rich session inspection sections for the Codex-style Summary sidebar (`O4`):
 *  - `SummaryContextSection`: live/estimated context window composition,
 *    auto-compaction threshold, session spend, and one-click Compact action.
 *  - `SummarySubagentsSection`: session-wide live + completed subagent summary,
 *    linking into the Run Context panel.
 *  - `SummaryEnvironmentSection`: where the commands run + collapsible loaded Skills
 *    and MCP tool inventory.
 *
 * Strictly reuses existing Cognia primitives (`useSessionContextWindow`,
 * `ContextDetailPanel`, `CompactNowButton`, `isSubagentPart`,
 * `resolveEffectiveSkills`, `useChatSandboxState`) with zero
 * reimplemented token math or parallel data fetching.
 */

import { useMemo, useState } from "react"
import { useTranslations } from "next-intl"
import { ChevronRightIcon, SparklesIcon, TerminalIcon } from "lucide-react"
import type { ChatSession } from "@cognia/agent-config-types"
import type { UIMessage } from "ai"

import { ContextDetailPanel } from "@/components/chat/context-detail-panel"
import { CompactNowButton } from "@/components/chat/context-usage-indicator"
import { useAgentContextWindow } from "@/components/chat/composer/hooks/use-agent-context-window"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import {
  useSessionContextWindow,
  useSessionWindowModel,
} from "@/hooks/chat/use-session-context-window"
import { isSubagentPart } from "@/lib/chat/parts-extensions"
import { composerReadSlice, selectVisibleMessages, useChatStore } from "@/stores/chat"
import { useOptionalCharacter, useOptionalSkillsByIds } from "@/lib/data-hooks/context"
import { resolveEffectiveSkills, type EffectiveSkillRef } from "@/lib/db/skills"
import { useChatSandboxState } from "@/hooks/sandbox/use-chat-sandbox-state"
import type { ChatSandboxState } from "@/lib/sandbox/chat-sandbox-state"
import { sumSessionUsage } from "@/lib/usage/context-usage"
import { estimateCostFromTotals } from "@/lib/usage/session-analytics"
import { cn } from "@/lib/utils"
import { useComposerEphemeralSkillIds } from "@/stores/chat"
import type { ContextBreakdown } from "@/lib/usage/context-breakdown"

import type { SummaryCardMode } from "./summary-card-placement"

const compactNumber = new Intl.NumberFormat("en-US", {
  notation: "compact",
  maximumFractionDigits: 1,
})

const wholePercent = new Intl.NumberFormat("en-US", {
  style: "percent",
  maximumFractionDigits: 0,
})

const oneDecimalPercent = new Intl.NumberFormat("en-US", {
  style: "percent",
  maximumFractionDigits: 1,
})

function formatUsd(usd: number): string {
  if (usd <= 0) return "$0.00"
  if (usd < 0.01) return `$${usd.toFixed(4)}`
  return `$${usd.toFixed(3)}`
}

export interface SummaryMcpServerSummary {
  name: string
  count: number
}

export interface SummaryInspectionModel {
  breakdown: ContextBreakdown
  used: number
  max: number
  reported: boolean
  fraction: number
  costUsd: number
  autoCompactThreshold: number | null
  compactionSupported: boolean
  assistantTurns: number
  subagentTotal: number
  subagentRunning: number
  activeSkillRefs: EffectiveSkillRef[]
  mcpServers: SummaryMcpServerSummary[]
  mcpCount: number
  sandbox: ChatSandboxState
  hasEnvironmentContent: boolean
}

/** The states in which the chat's commands run in a sandbox of its own. */
function isIsolated(sandbox: ChatSandboxState): boolean {
  return sandbox === "os" || sandbox === "container" || sandbox === "microvm"
}

export function useSummaryInspectionModel(
  session: ChatSession,
  messages: UIMessage[],
  _status: string
): SummaryInspectionModel {
  const character = useOptionalCharacter(session.characterId)
  const { modelId, providerId } = useSessionWindowModel(session)
  const agentWindow = useAgentContextWindow(session)
  const activeBranchByGroup = useChatStore((s) =>
    typeof composerReadSlice === "function"
      ? composerReadSlice(s, session.id).activeBranchByGroup
      : undefined
  )
  const visibleMessages = useMemo(
    () =>
      typeof selectVisibleMessages === "function"
        ? selectVisibleMessages(messages, activeBranchByGroup ?? {})
        : messages,
    [messages, activeBranchByGroup]
  )
  // Match `SessionUsagePanel` & `BottomToolbar`: native runtime reports win over
  // catalog defaults, whereas a Cognia-selected model owns the next turn's window.
  const { win, breakdown, compaction, agentOwned, assistantTurns } = useSessionContextWindow({
    sessionId: session.id,
    modelId,
    providerId,
    messages: visibleMessages,
    overrideMaxTokens: agentWindow?.maxTokens,
    preferOverrideMaxTokens: agentWindow?.source === "cognia",
    selectedModelContextWindow:
      agentWindow?.source === "cognia" ? (agentWindow.maxTokens ?? null) : undefined,
  })

  const costUsd = useMemo(() => {
    const totals = sumSessionUsage(visibleMessages)
    if (totals.totalCostUsd > 0) return totals.totalCostUsd
    return estimateCostFromTotals(totals, modelId, providerId) ?? 0
  }, [visibleMessages, modelId, providerId])

  // Scan across all conversation messages (matching Changes / Artifacts / Sources
  // session scope, rather than dropping earlier turns' subagents on follow-up).
  const subagents = useMemo(() => {
    let total = 0
    let running = 0
    for (const message of messages) {
      if (message.role !== "assistant") continue
      for (const part of (message.parts ?? []) as unknown[]) {
        if (!isSubagentPart(part)) continue
        total += 1
        if (part.status === "running" || part.status === "queued") running += 1
      }
    }
    return { total, running }
  }, [messages])

  const ephemeralSkillIds = useComposerEphemeralSkillIds(session.id)
  const activeSkillRefs = useMemo(
    () =>
      resolveEffectiveSkills({
        characterSkillIds: character?.skillIds,
        ephemeralSkillIds,
        disabledIds: session.disabledSkillIds,
      }).filter((ref) => !ref.inert),
    [character?.skillIds, ephemeralSkillIds, session.disabledSkillIds]
  )

  const { state: sandbox } = useChatSandboxState(session, character)

  const { mcpServers, mcpCount } = useMemo(() => {
    const mcpGroup = breakdown.groups.find((group) => group.id === "mcp")
    if (!mcpGroup) return { mcpServers: [] as SummaryMcpServerSummary[], mcpCount: 0 }
    const counts = new Map<string, number>()
    for (const item of mcpGroup.items) {
      const server = item.hint || item.label
      counts.set(server, (counts.get(server) ?? 0) + 1)
    }
    const servers = Array.from(counts.entries()).map(([name, count]) => ({ name, count }))
    return {
      mcpServers: servers,
      mcpCount: servers.length > 0 ? servers.length : mcpGroup.itemCount,
    }
  }, [breakdown.groups])

  const hasEnvironmentContent = activeSkillRefs.length > 0 || mcpCount > 0 || isIsolated(sandbox)

  return {
    breakdown,
    used: win.used,
    max: win.max,
    reported: win.reported,
    fraction: win.max > 0 ? Math.min(1, win.used / win.max) : 0,
    costUsd,
    autoCompactThreshold: compaction.threshold,
    // Manual compaction stays available whenever Cognia owns the turn (`!agentOwned`),
    // even if automatic compaction is disabled (`compaction.enabled === false`).
    compactionSupported: !agentOwned,
    assistantTurns,
    subagentTotal: subagents.total,
    subagentRunning: subagents.running,
    activeSkillRefs,
    mcpServers,
    mcpCount,
    sandbox,
    hasEnvironmentContent,
  }
}

export function SummaryContextSection({
  sessionId,
  model,
  mode,
}: {
  sessionId: string
  model: SummaryInspectionModel
  mode: SummaryCardMode
}) {
  const t = useTranslations("contextWorkbench.summaryCard")
  // Expand the full breakdown by default in the docked 280px Codex sidebar so
  // token composition is visible immediately; keep it collapsed in the compact
  // popover until clicked.
  const [detailOpen, setDetailOpen] = useState(mode === "dock")
  const [expandedGroups, setExpandedGroups] = useState<string[]>([])

  const hasOccupancy = model.reported
  const hasBreakdownRows = model.breakdown.groups.length > 0 || model.breakdown.free !== null
  const hasData = hasOccupancy || hasBreakdownRows
  const showCompactButton =
    model.compactionSupported && model.assistantTurns > 0 && (detailOpen || !hasBreakdownRows)

  return (
    <div
      className={cn(
        "px-2 py-1.5",
        mode === "dock" ? "border-b border-border/50 pb-2.5" : "border-b border-border/60 pb-2"
      )}
      data-testid="summary-row-context"
    >
      <div className="flex items-center justify-between gap-2 text-xs">
        <span className="font-medium text-muted-foreground">{t("contextTitle")}</span>
        <span className="flex items-center gap-1.5 font-mono text-[11px] tabular-nums">
          {model.costUsd > 0 ? (
            <span className="text-muted-foreground">{formatUsd(model.costUsd)}</span>
          ) : null}
          <span className="font-medium text-foreground">
            {hasOccupancy ? wholePercent.format(model.fraction) : "—"}
          </span>
        </span>
      </div>

      {hasData ? (
        <>
          <div className="mt-1 flex items-center justify-between gap-2 font-mono text-[11px] tabular-nums text-muted-foreground">
            <span>
              {t("contextTokens", {
                used: hasOccupancy ? compactNumber.format(model.used) : "—",
                max: compactNumber.format(model.max),
              })}
            </span>
            {model.autoCompactThreshold !== null ? (
              <span>
                {t("contextAutoCompact", {
                  percent: oneDecimalPercent.format(model.autoCompactThreshold),
                })}
              </span>
            ) : null}
          </div>

          <ContextDetailPanel
            breakdown={model.breakdown}
            open={detailOpen}
            onOpenChange={setDetailOpen}
            expanded={expandedGroups}
            onExpandedChange={setExpandedGroups}
            className="mt-1.5 border-t-0 pt-0"
          />

          {showCompactButton ? (
            <div className="mt-1.5 flex justify-end">
              <CompactNowButton
                sessionId={sessionId}
                usedTokens={model.used}
                turns={model.assistantTurns}
                supported={model.compactionSupported}
              />
            </div>
          ) : null}
        </>
      ) : (
        <p className="mt-1 text-xs text-muted-foreground">{t("contextNoData")}</p>
      )}
    </div>
  )
}

export function SummarySubagentsSection({
  total,
  running,
  onOpenRunContext,
}: {
  total: number
  running: number
  onOpenRunContext: () => void
}) {
  const t = useTranslations("contextWorkbench.summaryCard")

  return (
    <button
      type="button"
      onClick={onOpenRunContext}
      data-testid="summary-row-subagents"
      className="flex h-8 w-full min-w-0 items-center gap-2.5 rounded-lg px-2 text-left text-[13px] transition-colors hover:bg-accent focus-visible:bg-accent focus-visible:outline-none"
    >
      <span className="flex shrink-0 items-center" aria-hidden>
        <span
          className={cn(
            "size-2.5 rounded-full ring-2 ring-background",
            running > 0 ? "bg-info motion-safe:animate-pulse" : "bg-emerald-500/80"
          )}
        />
        {total > 1 ? (
          <span className="-ml-1 size-2.5 rounded-full bg-sky-500/80 ring-2 ring-background" />
        ) : null}
      </span>
      <span className="min-w-0 flex-1 truncate">{t("rows.subagents")}</span>
      <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
        {running > 0
          ? t("subagentsRunning", { count: running })
          : total > 0
            ? t("subagentsCompleted", { count: total })
            : t("subagentsNone")}
      </span>
    </button>
  )
}

export function SummaryEnvironmentSection({
  model,
  onManageSources,
}: {
  model: SummaryInspectionModel
  onManageSources: () => void
}) {
  const t = useTranslations("contextWorkbench.summaryCard")
  const [open, setOpen] = useState(false)

  const resolvedSkills = useOptionalSkillsByIds(model.activeSkillRefs.map((ref) => ref.id))
  const hasDetails = model.activeSkillRefs.length > 0 || model.mcpServers.length > 0

  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      className="mt-1 border-t border-border/60 pt-1"
      data-testid="summary-row-environment"
    >
      <div className="flex h-7 items-center justify-between px-2 text-xs text-muted-foreground">
        <span>{t("rows.environment")}</span>
        <span
          className={cn(
            "font-mono text-[10.5px]",
            isIsolated(model.sandbox) ? "text-success" : "text-muted-foreground"
          )}
        >
          {t(`envSandbox.${model.sandbox}`)}
        </span>
      </div>

      <CollapsibleTrigger
        className="flex h-8 w-full min-w-0 items-center gap-2 rounded-lg px-2 text-left text-xs text-foreground transition-colors hover:bg-accent focus-visible:bg-accent focus-visible:outline-none"
        data-testid="summary-env-toggle"
      >
        <TerminalIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <span className="min-w-0 flex-1 truncate">
          {model.activeSkillRefs.length > 0 || model.mcpCount > 0
            ? t("envSummary", { skills: model.activeSkillRefs.length, mcp: model.mcpCount })
            : t("envNone")}
        </span>
        <ChevronRightIcon
          className={cn(
            "size-3.5 shrink-0 text-muted-foreground transition-transform duration-150",
            open && "rotate-90"
          )}
          aria-hidden
        />
      </CollapsibleTrigger>

      <CollapsibleContent className="space-y-1 px-2 pb-1.5 pt-1 text-xs">
        {hasDetails ? (
          <>
            {model.activeSkillRefs.map((ref) => {
              const skill = resolvedSkills?.find((item) => item.id === ref.id)
              return (
                <div
                  key={ref.id}
                  className="flex items-center justify-between gap-2 pl-4 text-[11.5px] text-muted-foreground"
                >
                  <span className="flex min-w-0 items-center gap-1.5 truncate">
                    <SparklesIcon className="size-3 shrink-0" aria-hidden />
                    <span className="truncate">{skill?.name ?? ref.id}</span>
                  </span>
                  <span className="shrink-0 font-mono text-[10px]">{t("envSkillBadge")}</span>
                </div>
              )
            })}
            {model.mcpServers.map((server) => (
              <div
                key={server.name}
                className="flex items-center justify-between gap-2 pl-4 text-[11.5px] text-muted-foreground"
              >
                <span className="flex min-w-0 items-center gap-1.5 truncate">
                  <span className="size-1.5 shrink-0 rounded-full bg-success" aria-hidden />
                  <span className="truncate">{server.name}</span>
                </span>
                <span className="shrink-0 font-mono text-[10px]">
                  {t("envMcpTools", { count: server.count })}
                </span>
              </div>
            ))}
          </>
        ) : null}

        <button
          type="button"
          onClick={onManageSources}
          className="mt-1 pl-4 text-[11px] font-medium text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
        >
          {t("addSource")}
        </button>
      </CollapsibleContent>
    </Collapsible>
  )
}
