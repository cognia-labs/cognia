"use client"

import { useDeferredValue, useMemo, useState } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import {
  CircleSlashIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
  WrenchIcon,
  XIcon,
} from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { Spinner } from "@/components/ui/spinner"
import { cn } from "@/lib/utils"
import { loggers } from "@cognia/logging"
import { updateMcpServer } from "@/lib/db/mcp-servers"
import { useMcpServerTools, type UseMcpServerTools } from "@/hooks/mcp/use-mcp-server-tools"
import {
  isToolPattern,
  matchesToolPattern,
  matchingToolPatterns,
  normalizeToolRuleList,
  normalizeToolPermissionRules,
} from "@/lib/mcp/tool-rules"
import type { McpServer } from "@cognia/agent-config-types"

interface Props {
  server: McpServer
  /** Omit the outer Card chrome when rendered inside the dedicated Tools sub-tab. */
  embedded?: boolean
  /** Optional shared hook state from McpServerDetail to avoid duplicate live queries. */
  toolsState?: UseMcpServerTools
}

type PolicyChoice = "default" | "ask" | "deny"
const POLICY_ORDER: readonly PolicyChoice[] = ["default", "ask", "deny"]

/**
 * Per-tool governance for one server: exposure switches, honest 3-way runtime
 * approval policies (`default | ask | deny`), glob deny rules covering future
 * tools, and orphan-rule cleanup.
 *
 * Pattern-blocked rows display a locked switch and an explicit "rule <pattern>"
 * badge rather than falsely highlighting "Always deny", so the two rule layers
 * stay unambiguous.
 */
export function McpToolRulesCard({ server, embedded = false, toolsState }: Props) {
  if (toolsState) {
    return <McpToolRulesView server={server} embedded={embedded} state={toolsState} />
  }
  return <McpToolRulesSelfLoading server={server} embedded={embedded} />
}

function McpToolRulesSelfLoading({ server, embedded }: { server: McpServer; embedded: boolean }) {
  const state = useMcpServerTools(server)
  return <McpToolRulesView server={server} embedded={embedded} state={state} />
}

function McpToolRulesView({
  server,
  embedded,
  state,
}: {
  server: McpServer
  embedded: boolean
  state: UseMcpServerTools
}) {
  const t = useTranslations("mcp.tools")
  const tList = useTranslations("mcp.list")
  const tReason = useTranslations("mcp.hold.reason")
  const { tools, discoveredAt, discovering, error, discover, canDiscover, loading } = state
  const unavailable = state.hold ? tReason(state.hold) : t("desktopOnly")
  const [query, setQuery] = useState("")
  const deferredQuery = useDeferredValue(query)
  const [onlyRestricted, setOnlyRestricted] = useState(false)
  const [patternDraft, setPatternDraft] = useState("")
  const [saving, setSaving] = useState(false)

  const explicit = useMemo(
    () => normalizeToolRuleList(server.disallowedTools),
    [server.disallowedTools]
  )
  const patterns = useMemo(
    () => normalizeToolRuleList(server.disallowedToolPatterns),
    [server.disallowedToolPatterns]
  )
  const rules = useMemo(
    () => ({
      disallowedTools: explicit,
      disallowedToolPatterns: patterns,
      toolPermissionRules: server.toolPermissionRules,
    }),
    [explicit, patterns, server.toolPermissionRules]
  )
  const policies = useMemo(
    () => normalizeToolPermissionRules(server.toolPermissionRules),
    [server.toolPermissionRules]
  )

  const restrictedCount = useMemo(
    () =>
      tools.filter(
        (tool) =>
          explicit.includes(tool.name) ||
          matchingToolPatterns(tool.name, rules).length > 0 ||
          policies.some((rule) => rule.name === tool.name)
      ).length,
    [tools, explicit, rules, policies]
  )

  const filtered = useMemo(() => {
    const q = deferredQuery.trim().toLowerCase()
    return tools.filter((tool) => {
      if (onlyRestricted) {
        const restricted =
          explicit.includes(tool.name) ||
          matchingToolPatterns(tool.name, rules).length > 0 ||
          policies.some((rule) => rule.name === tool.name)
        if (!restricted) return false
      }
      if (!q) return true
      return (
        tool.name.toLowerCase().includes(q) || (tool.description ?? "").toLowerCase().includes(q)
      )
    })
  }, [tools, deferredQuery, onlyRestricted, explicit, rules, policies])

  // Deny rules pinned against tools this server no longer reports. They keep
  // working (the name is still sent to the SDK), so they must stay visible and
  // removable instead of vanishing with the tool.
  const orphanRules = useMemo(() => {
    const known = new Set(tools.map((tool) => tool.name))
    return [...new Set([...explicit, ...policies.map((rule) => rule.name)])].filter(
      (name) => !known.has(name)
    )
  }, [explicit, tools, policies])

  const deniedCount = useMemo(
    () =>
      tools.filter(
        (tool) =>
          explicit.includes(tool.name) ||
          matchingToolPatterns(tool.name, rules).length > 0 ||
          policies.some((rule) => rule.name === tool.name && rule.decision === "deny")
      ).length,
    [tools, explicit, rules, policies]
  )

  const persist = async (patch: {
    disallowedTools?: string[]
    disallowedToolPatterns?: string[]
    toolPermissionRules?: McpServer["toolPermissionRules"]
  }): Promise<boolean> => {
    setSaving(true)
    try {
      await updateMcpServer(server.id, patch)
      loggers.mcp.info("settings.toolRulesUpdated", {
        id: server.id,
        explicit: patch.disallowedTools?.length,
        patterns: patch.disallowedToolPatterns?.length,
      })
      return true
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
      loggers.mcp.error("settings.toolRulesUpdateFailed", err, { id: server.id })
      return false
    } finally {
      setSaving(false)
    }
  }

  const setToolAllowed = (name: string, allowed: boolean) => {
    const next = allowed ? explicit.filter((tool) => tool !== name) : [...explicit, name]
    void persist({
      disallowedTools: normalizeToolRuleList(next),
      ...(allowed && policies.some((rule) => rule.name === name && rule.decision === "deny")
        ? { toolPermissionRules: policies.filter((rule) => rule.name !== name) }
        : {}),
    })
  }

  const setPolicy = (name: string, decision: PolicyChoice): Promise<boolean> => {
    const next = policies.filter((rule) => rule.name !== name)
    if (decision === "ask" || decision === "deny") next.push({ name, decision })
    return persist({ toolPermissionRules: normalizeToolPermissionRules(next) })
  }

  const denyAllFiltered = () => {
    const names = filtered
      .filter((tool) => matchingToolPatterns(tool.name, rules).length === 0)
      .map((tool) => tool.name)
    const deniedSet = new Set(names)
    void persist({
      disallowedTools: normalizeToolRuleList([...explicit, ...names]),
      ...(policies.some((rule) => deniedSet.has(rule.name))
        ? { toolPermissionRules: policies.filter((rule) => !deniedSet.has(rule.name)) }
        : {}),
    })
  }

  const allowAllFiltered = () => {
    const names = new Set(filtered.map((tool) => tool.name))
    void persist({
      disallowedTools: explicit.filter((tool) => !names.has(tool)),
      ...(policies.some((rule) => names.has(rule.name) && rule.decision === "deny")
        ? {
            toolPermissionRules: policies.filter(
              (rule) => !names.has(rule.name) || rule.decision !== "deny"
            ),
          }
        : {}),
    })
  }

  const addPattern = (raw: string) => {
    const pattern = raw.trim()
    if (!pattern) return
    setPatternDraft("")
    if (patterns.includes(pattern)) return
    void persist({ disallowedToolPatterns: normalizeToolRuleList([...patterns, pattern]) })
  }

  const removePattern = (pattern: string) => {
    void persist({ disallowedToolPatterns: patterns.filter((entry) => entry !== pattern) })
  }

  const busy = saving || discovering

  const body = (
    <div className="space-y-3" data-testid={embedded ? "mcp-tool-rules-card" : undefined}>
      {error && <p className="text-xs text-destructive">{error}</p>}

      {tools.length === 0 ? (
        <div className="flex flex-col items-center gap-2.5 rounded-lg border border-dashed bg-card p-6 text-center">
          <p className="text-xs text-muted-foreground">
            {loading ? t("loading") : canDiscover ? t("emptyDesktop") : unavailable}
          </p>
          {canDiscover && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => void discover()}
              disabled={busy}
              title={t("refreshTooltip")}
            >
              {discovering ? (
                <Spinner className="mr-1.5 size-3.5" />
              ) : (
                <RefreshCwIcon className="mr-1.5 size-3.5" />
              )}
              {t("refresh")}
            </Button>
          )}
        </div>
      ) : (
        <>
          {/* Single toolbar row: search + Save-as-Rule + Refresh + Allow All + Deny All */}
          <div className="flex flex-wrap items-center gap-1.5">
            <div className="relative min-w-40 flex-1">
              <SearchIcon className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape" && query) {
                    event.preventDefault()
                    setQuery("")
                  }
                }}
                placeholder={t("searchPlaceholder")}
                className={cn("h-8 pl-8 text-xs", query && "pr-7")}
                aria-label={t("searchPlaceholder")}
              />
              {query && (
                <button
                  type="button"
                  onClick={() => setQuery("")}
                  aria-label={tList("clearSearch")}
                  className="absolute right-1.5 top-1/2 inline-flex size-5 -translate-y-1/2 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  <XIcon className="size-3" />
                </button>
              )}
            </div>
            {(restrictedCount > 0 || onlyRestricted) && (
              <Button
                type="button"
                variant={onlyRestricted ? "default" : "outline"}
                size="sm"
                className="h-8 text-xs"
                aria-pressed={onlyRestricted}
                data-testid="mcp-tools-only-restricted"
                onClick={() => setOnlyRestricted((prev) => !prev)}
              >
                {t("onlyRestricted", { count: restrictedCount })}
              </Button>
            )}
            {query.trim() && (
              <Button
                variant="outline"
                size="sm"
                className="h-8 text-xs"
                onClick={() => addPattern(`*${query.trim()}*`)}
                disabled={busy}
                title={t("denyMatchingTooltip")}
              >
                <CircleSlashIcon className="mr-1 size-3.5" />
                {t("denyMatchingPattern", { pattern: `*${query.trim()}*` })}
              </Button>
            )}
            <Button
              variant="outline"
              size="sm"
              className="h-8 text-xs"
              onClick={() => void discover()}
              disabled={!canDiscover || busy}
              title={canDiscover ? t("refreshTooltip") : unavailable}
            >
              {discovering ? (
                <Spinner className="size-3.5 sm:mr-1.5" />
              ) : (
                <RefreshCwIcon className="size-3.5 sm:mr-1.5" />
              )}
              <span className="hidden sm:inline">{t("refresh")}</span>
            </Button>
            <Button
              variant="outline"
              size="sm"
              className="h-8 text-xs"
              onClick={allowAllFiltered}
              disabled={busy || filtered.length === 0}
            >
              {t("allowAll")}
            </Button>
            <Button
              variant="outline"
              size="sm"
              className="h-8 text-xs"
              onClick={denyAllFiltered}
              disabled={busy || filtered.length === 0}
            >
              {t("denyAll")}
            </Button>
          </div>

          {/* Compact Glob Rules strip + discovery timestamp */}
          <div className="space-y-1.5 rounded-lg border bg-muted/40 px-3 py-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[11px] font-medium text-muted-foreground">
                {t("patternsTitle")}
              </span>
              {patterns.map((pattern) => {
                const hits = tools.filter((tool) => matchesToolPattern(tool.name, pattern)).length
                return (
                  <span
                    key={pattern}
                    className="inline-flex items-center gap-1 rounded-md border border-destructive/25 bg-destructive/10 px-1.5 py-0.5 text-[10px] text-destructive"
                    data-testid={`mcp-tool-pattern-${pattern}`}
                  >
                    <code className="font-mono font-medium">{pattern}</code>
                    <span className="tabular-nums opacity-80">
                      {t("patternHits", { count: hits })}
                    </span>
                    <button
                      type="button"
                      className="ml-0.5 inline-flex size-3.5 items-center justify-center rounded hover:bg-destructive/15 disabled:opacity-50"
                      onClick={() => removePattern(pattern)}
                      disabled={busy}
                      aria-label={t("removePattern", { pattern })}
                    >
                      <XIcon className="size-2.5" />
                    </button>
                  </span>
                )
              })}
              {patterns.length === 0 && (
                <span className="text-[11px] text-muted-foreground">{t("patternsEmpty")}</span>
              )}
              <div className="flex items-center gap-1">
                <Input
                  value={patternDraft}
                  onChange={(event) => setPatternDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault()
                      addPattern(patternDraft)
                    }
                  }}
                  placeholder={t("patternPlaceholder")}
                  className="h-6 w-36 bg-background font-mono text-[11px]"
                  aria-label={t("patternPlaceholder")}
                />
                <Button
                  variant="outline"
                  size="icon"
                  className="size-6 shrink-0"
                  onClick={() => addPattern(patternDraft)}
                  disabled={busy || !patternDraft.trim()}
                  aria-label={t("addPattern")}
                >
                  <PlusIcon className="size-3" />
                </Button>
              </div>
              {discoveredAt && (
                <span className="ml-auto text-[10px] text-muted-foreground">
                  {t("discoveredAt", { time: new Date(discoveredAt).toLocaleString() })}
                </span>
              )}
            </div>
            {patternDraft.trim() && !isToolPattern(patternDraft) ? (
              <p className="text-[10px] text-amber-600 dark:text-amber-400">
                {t("patternLiteral")}
              </p>
            ) : (
              <p className="text-[10px] text-muted-foreground">{t("patternsHint")}</p>
            )}
          </div>

          {/* Tool list with honest 3-way runtime permission segmented control */}
          <div className="overflow-hidden rounded-lg border bg-card" data-testid="mcp-tool-list">
            <div className="flex items-center justify-between border-b bg-muted/50 px-3 py-1.5 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
              <span>{t("colExposeAndName")}</span>
              <span>{t("colRuntimePolicy")}</span>
            </div>
            {filtered.length === 0 ? (
              <p className="p-4 text-center text-xs text-muted-foreground">{t("noMatch")}</p>
            ) : (
              <div className="divide-y">
                {filtered.map((tool) => {
                  const matched = matchingToolPatterns(tool.name, rules)
                  const pinned = explicit.includes(tool.name)
                  const policy: PolicyChoice =
                    policies.find((rule) => rule.name === tool.name)?.decision ?? "default"
                  const denied = pinned || matched.length > 0 || policy === "deny"
                  const policyHardDisabled = discovering || pinned || matched.length > 0
                  const policyInert = saving || policyHardDisabled
                  return (
                    <div
                      key={tool.name}
                      className={cn(
                        "flex flex-wrap items-center gap-2.5 px-3 py-2",
                        matched.length > 0 && "bg-destructive/5"
                      )}
                      data-testid={`mcp-tool-row-${tool.name}`}
                    >
                      <Switch
                        checked={!denied}
                        disabled={busy || matched.length > 0}
                        onCheckedChange={(value) => setToolAllowed(tool.name, value)}
                        aria-label={
                          denied
                            ? t("allowToolAria", { name: tool.name })
                            : t("denyToolAria", { name: tool.name })
                        }
                      />
                      <div className="min-w-36 flex-1">
                        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                          <span
                            className={cn(
                              "truncate font-mono text-[11.5px] font-medium",
                              denied && "text-muted-foreground line-through"
                            )}
                          >
                            {tool.name}
                          </span>
                          {tool.annotations?.title && tool.annotations.title !== tool.name && (
                            <span className="truncate text-[10px] text-muted-foreground">
                              ({tool.annotations.title})
                            </span>
                          )}
                          {tool.annotations?.readOnlyHint === true && (
                            <Badge
                              variant="secondary"
                              className="h-4 bg-emerald-500/10 px-1 text-[9px] text-emerald-700 dark:text-emerald-300"
                            >
                              {t("readOnlyHint")}
                            </Badge>
                          )}
                          {tool.annotations?.idempotentHint === true && (
                            <Badge variant="secondary" className="h-4 px-1 text-[9px]">
                              {t("idempotentHint")}
                            </Badge>
                          )}
                          {tool.annotations?.openWorldHint === true && (
                            <Badge variant="outline" className="h-4 px-1 text-[9px]">
                              {t("openWorldHint")}
                            </Badge>
                          )}
                          {tool.annotations?.destructiveHint === true && (
                            <Badge
                              variant="destructive"
                              className="h-4 px-1 text-[9px]"
                              data-testid={`mcp-tool-destructive-${tool.name}`}
                            >
                              {t("destructiveHint")}
                            </Badge>
                          )}
                        </div>
                        {tool.description && (
                          <p className="mt-0.5 line-clamp-2 text-[10.5px] text-muted-foreground">
                            {tool.description}
                          </p>
                        )}
                      </div>

                      {matched.length > 0 ? (
                        <Badge
                          variant="outline"
                          className="h-6 shrink-0 font-mono text-[10px] text-muted-foreground"
                          data-testid={`mcp-tool-pattern-lock-${tool.name}`}
                        >
                          {t("deniedByPattern", { pattern: matched[0] })}
                        </Badge>
                      ) : (
                        <div
                          role="radiogroup"
                          aria-label={t("policyAria", { name: tool.name })}
                          className={cn(
                            "inline-flex shrink-0 overflow-hidden rounded-md border bg-background",
                            policyInert && "opacity-50"
                          )}
                          onKeyDown={(event) => {
                            if (policyInert) return
                            const idx = POLICY_ORDER.indexOf(policy)
                            const nextIdx =
                              event.key === "ArrowRight" || event.key === "ArrowDown"
                                ? (idx + 1) % POLICY_ORDER.length
                                : event.key === "ArrowLeft" || event.key === "ArrowUp"
                                  ? (idx - 1 + POLICY_ORDER.length) % POLICY_ORDER.length
                                  : event.key === "Home"
                                    ? 0
                                    : event.key === "End"
                                      ? POLICY_ORDER.length - 1
                                      : -1
                            if (nextIdx < 0) return
                            event.preventDefault()
                            const groupEl = event.currentTarget
                            const nextValue = POLICY_ORDER[nextIdx]!
                            groupEl
                              .querySelector<HTMLButtonElement>(`[data-policy="${nextValue}"]`)
                              ?.focus()
                            void setPolicy(tool.name, nextValue).then((ok) => {
                              if (!ok) {
                                groupEl
                                  .querySelector<HTMLButtonElement>('[aria-checked="true"]')
                                  ?.focus()
                              }
                            })
                          }}
                        >
                          {(
                            [
                              { value: "default", label: t("policyDefault") },
                              { value: "ask", label: t("policyAsk") },
                              { value: "deny", label: t("policyDeny") },
                            ] as const
                          ).map((opt) => {
                            const selected = policy === opt.value
                            return (
                              <button
                                key={opt.value}
                                type="button"
                                role="radio"
                                data-policy={opt.value}
                                aria-checked={selected}
                                aria-disabled={policyInert || undefined}
                                tabIndex={selected ? 0 : -1}
                                disabled={policyHardDisabled}
                                onClick={() => {
                                  if (!policyInert) setPolicy(tool.name, opt.value)
                                }}
                                className={cn(
                                  "border-r px-2 py-1 text-[10.5px] transition-colors last:border-r-0",
                                  selected
                                    ? opt.value === "ask"
                                      ? "bg-amber-500/15 font-semibold text-amber-700 dark:text-amber-300"
                                      : opt.value === "deny"
                                        ? "bg-destructive/15 font-semibold text-destructive"
                                        : "bg-muted font-semibold text-foreground"
                                    : "text-muted-foreground hover:bg-accent hover:text-foreground"
                                )}
                              >
                                {opt.label}
                              </button>
                            )
                          })}
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        </>
      )}

      {/* Rules strip when no tools discovered yet, so users can still inspect/edit glob rules */}
      {tools.length === 0 && (
        <div className="space-y-1.5 rounded-lg border bg-muted/40 p-2.5">
          <p className="text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
            {t("patternsTitle")}
          </p>
          <p className="text-[10px] text-muted-foreground">{t("patternsHint")}</p>
          <div className="flex flex-wrap items-center gap-1.5">
            {patterns.map((pattern) => (
              <span
                key={pattern}
                className="inline-flex items-center gap-1 rounded-md border bg-background px-2 py-0.5 text-[10px]"
                data-testid={`mcp-tool-pattern-${pattern}`}
              >
                <code className="font-mono">{pattern}</code>
                <span className="tabular-nums text-muted-foreground">
                  {t("patternHits", { count: 0 })}
                </span>
                <Button
                  variant="ghost"
                  size="icon"
                  className="size-4"
                  onClick={() => removePattern(pattern)}
                  disabled={busy}
                  aria-label={t("removePattern", { pattern })}
                >
                  <XIcon className="size-3" />
                </Button>
              </span>
            ))}
            {patterns.length === 0 && (
              <span className="text-[10px] text-muted-foreground">{t("patternsEmpty")}</span>
            )}
          </div>
          <div className="flex items-center gap-1.5">
            <Input
              value={patternDraft}
              onChange={(event) => setPatternDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault()
                  addPattern(patternDraft)
                }
              }}
              placeholder={t("patternPlaceholder")}
              className="h-7 font-mono text-[11px]"
              aria-label={t("patternPlaceholder")}
            />
            <Button
              variant="outline"
              size="sm"
              className="h-7 shrink-0"
              onClick={() => addPattern(patternDraft)}
              disabled={busy || !patternDraft.trim()}
              aria-label={t("addPattern")}
            >
              <PlusIcon className="size-3.5" />
            </Button>
          </div>
          {patternDraft.trim() && !isToolPattern(patternDraft) && (
            <p className="text-[10px] text-amber-600 dark:text-amber-400">{t("patternLiteral")}</p>
          )}
        </div>
      )}

      {/* Orphan rules preserved for tools no longer reported by the server */}
      {orphanRules.length > 0 && (
        <div
          className="space-y-1.5 rounded-lg border border-dashed p-2.5"
          data-testid="mcp-orphan-rules"
        >
          <p className="text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
            {t("orphansTitle")}
          </p>
          <p className="text-[10px] text-muted-foreground">{t("orphansHint")}</p>
          <div className="flex flex-wrap gap-1.5">
            {orphanRules.map((name) => (
              <span
                key={name}
                className="inline-flex items-center gap-1 rounded-md border bg-background px-2 py-0.5 font-mono text-[10px]"
              >
                {name}
                <Button
                  variant="ghost"
                  size="icon"
                  className="size-4"
                  onClick={() =>
                    void persist({
                      disallowedTools: explicit.filter((tool) => tool !== name),
                      ...(policies.some((rule) => rule.name === name)
                        ? { toolPermissionRules: policies.filter((rule) => rule.name !== name) }
                        : {}),
                    })
                  }
                  disabled={busy}
                  aria-label={t("removeOrphan", { name })}
                >
                  <XIcon className="size-3" />
                </Button>
              </span>
            ))}
          </div>
        </div>
      )}
    </div>
  )

  if (embedded) return body

  return (
    <div className="space-y-3 rounded-lg border bg-card p-3" data-testid="mcp-tool-rules-card">
      <div className="space-y-0.5">
        <h3 className="flex flex-wrap items-center gap-2 text-xs font-semibold">
          <WrenchIcon className="size-3.5" />
          {t("title")}
          {tools.length > 0 && (
            <Badge variant="secondary" className="text-[10px] tabular-nums">
              {t("countBadge", { total: tools.length, denied: deniedCount })}
            </Badge>
          )}
        </h3>
        <p className="text-[11px] text-muted-foreground">{t("subtitle")}</p>
      </div>
      {body}
    </div>
  )
}
