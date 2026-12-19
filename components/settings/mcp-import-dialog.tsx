"use client"

// Multi-agent MCP import dialog. Three steps inside a single dialog:
//   1. Pick an Agent — see file path + parse status.
//   2. Preview the detected servers (checkboxes; default-all-selected).
//   3. Pick a strategy (skip / overwrite / duplicate) and confirm.
//
// On confirm, calls `importFromAgent` which delegates to bulkImportMcpServers
// and then flips `appsEnabled[agent]=true` for each imported name. CCSwitch
// semantics: on name collision, existing entries WIN — the only thing that
// changes is the per-agent flag.

import { useCallback, useEffect, useRef, useState } from "react"
import { toast } from "sonner"
import { useTranslations } from "next-intl"
import { CheckCircle2Icon, DownloadIcon, FolderXIcon, Loader2Icon, ServerIcon } from "lucide-react"
import { loggers } from "@cognia/logging"

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { ScrollArea } from "@/components/ui/scroll-area"
import { cn } from "@/lib/utils"

import { MCP_AGENT_ADAPTERS } from "@/lib/mcp/config-adapters"
import {
  previewAgentImport,
  previewProjectMcpImport,
  type AgentImportPreview,
} from "@/lib/mcp/agent-config-sync"
import { readAgentConfig } from "@/lib/native/agent-config"
import { isTauri } from "@/lib/tauri"
import type { AgentId } from "@cognia/agent-config-types"
import type { McpImportStrategy } from "@/lib/db/mcp-servers"

import { refreshAgentStatuses } from "@/hooks/agent/use-agent-status"
import { summarizeServer } from "./mcp/mcp-server-utils"

interface AgentSlot {
  id: AgentId
  displayName: string
  description?: string
  /** Path on disk, or null if unsupported on this OS / unresolved yet. */
  path: string | null
  exists: boolean
  parseError?: string
  /** Number of servers we'd import. Pre-computed when the file exists. */
  draftCount: number
}

interface ImportDialogProps {
  /** Optional render-prop trigger; falls back to a default "Import…" button when uncontrolled. */
  trigger?: React.ReactNode
  /** Optional controlled open state (omits DialogTrigger when provided). */
  open?: boolean
  /** Controlled open-change callback. */
  onOpenChange?: (open: boolean) => void
  /** Optional agent to auto-preview when opening in controlled mode. */
  initialAgent?: AgentId | null
  /** Optional project directory to auto-load `.mcp.json` when opening in controlled mode. */
  initialProjectCwd?: string | null
  /** Fires after a successful import so the parent can refresh chip state. */
  onImported?: () => void
}

export function McpImportDialog({
  trigger,
  open: controlledOpen,
  onOpenChange,
  initialAgent = null,
  initialProjectCwd = null,
  onImported,
}: ImportDialogProps) {
  const t = useTranslations("mcp.import")
  const tRoot = useTranslations("mcp")
  const isControlled = controlledOpen !== undefined
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false)
  const open = isControlled ? controlledOpen : uncontrolledOpen
  const [prevOpen, setPrevOpen] = useState(open)
  const [prevInitialAgent, setPrevInitialAgent] = useState(initialAgent)
  const [prevInitialProjectCwd, setPrevInitialProjectCwd] = useState(initialProjectCwd)
  const [slots, setSlots] = useState<AgentSlot[]>([])
  const [picked, setPicked] = useState<AgentId | "project" | null>(null)
  const [backedOut, setBackedOut] = useState(false)
  const [projectCwd, setProjectCwd] = useState(initialProjectCwd ?? "")
  const [projectLoading, setProjectLoading] = useState(false)
  const [projectError, setProjectError] = useState<string | null>(null)
  const [preview, setPreview] = useState<AgentImportPreview | null>(null)
  const [chosen, setChosen] = useState<Set<string>>(new Set())
  const [strategy, setStrategy] = useState<McpImportStrategy>("skip")
  const [busy, setBusy] = useState(false)
  const pickReqRef = useRef(0)

  // Reset step state whenever `open` transitions to false, including external
  // controlled closes (`closeImport()`) where Radix does not fire onOpenChange.
  if (open !== prevOpen) {
    setPrevOpen(open)
    if (!open) {
      setPicked(null)
      setBackedOut(false)
      setProjectLoading(false)
      setProjectError(null)
      setPreview(null)
      setChosen(new Set())
      setStrategy("skip")
    } else if (initialProjectCwd) {
      setProjectCwd(initialProjectCwd)
    }
  }

  // Clear stale preview if `initialAgent` changes while the dialog stays open.
  if (initialAgent !== prevInitialAgent) {
    setPrevInitialAgent(initialAgent)
    if (open) {
      setPicked(null)
      setBackedOut(false)
      setPreview(null)
      setChosen(new Set())
    }
  }

  // Sync projectCwd & clear stale preview if `initialProjectCwd` changes.
  if (initialProjectCwd !== prevInitialProjectCwd) {
    setPrevInitialProjectCwd(initialProjectCwd)
    if (initialProjectCwd) setProjectCwd(initialProjectCwd)
    if (open) {
      setPicked(null)
      setBackedOut(false)
      setProjectError(null)
      setPreview(null)
      setChosen(new Set())
    }
  }

  // Invalidate any in-flight preview request on external controlled close.
  useEffect(() => {
    if (!open) pickReqRef.current += 1
  }, [open])

  // Derive the active target immediately when opened with `initialAgent` or
  // `initialProjectCwd` so Step 2 shows its loading spinner instead of flashing Step 1.
  const activePicked: AgentId | "project" | null =
    picked ??
    (open && !backedOut
      ? initialAgent
        ? initialAgent
        : initialProjectCwd
          ? "project"
          : null
      : null)

  // Probe each agent on open. Cheap: parallel IPC.
  useEffect(() => {
    if (!open || !isTauri()) return
    let cancelled = false
    void Promise.all(
      MCP_AGENT_ADAPTERS.map(async (a) => {
        try {
          const cfg = await readAgentConfig(a.id)
          // Heuristic for the count: re-parse with the adapter so quirks apply.
          const drafts = cfg.parsed != null ? a.parse(cfg.parsed) : []
          return {
            id: a.id,
            displayName: a.displayName,
            description: a.description,
            path: cfg.path,
            exists: cfg.exists,
            parseError: cfg.parseError,
            draftCount: drafts.length,
          } satisfies AgentSlot
        } catch (err) {
          return {
            id: a.id,
            displayName: a.displayName,
            description: a.description,
            path: null,
            exists: false,
            parseError: err instanceof Error ? err.message : String(err),
            draftCount: 0,
          } satisfies AgentSlot
        }
      })
    ).then((next) => {
      if (!cancelled) setSlots(next)
    })
    return () => {
      cancelled = true
    }
  }, [open])

  const resetSelection = () => {
    pickReqRef.current += 1
    setPicked(null)
    setBackedOut(true)
    setProjectError(null)
    setPreview(null)
    setChosen(new Set())
  }

  // Reset on close so the next open starts clean. Done in the change
  // callback rather than an effect to avoid a setState-in-effect lint hit.
  const handleOpenChange = (next: boolean) => {
    if (!isControlled) setUncontrolledOpen(next)
    onOpenChange?.(next)
    if (!next) {
      pickReqRef.current += 1
      setPicked(null)
      setBackedOut(false)
      setProjectError(null)
      setPreview(null)
      setChosen(new Set())
      setStrategy("skip")
    }
  }

  const onPick = useCallback(async (id: AgentId) => {
    const reqId = ++pickReqRef.current
    setBackedOut(false)
    setPicked(id)
    setPreview(null)
    setChosen(new Set())
    try {
      const p = await previewAgentImport(id)
      if (pickReqRef.current !== reqId) return
      loggers.mcp.info("import.previewLoaded", { agent: id, count: p.drafts.length })
      setPreview(p)
      setChosen(new Set(p.drafts.map((d) => d.name)))
    } catch (err) {
      if (pickReqRef.current !== reqId) return
      setPicked(null)
      setBackedOut(true)
      loggers.mcp.error("import.previewFailed", err, { agent: id })
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }, [])

  // When opened with a pre-targeted agent (e.g. "Import unmanaged" from the
  // drift banner), load that agent's preview without flashing Step 1 or racing
  // manual picks.
  useEffect(() => {
    if (!open || !initialAgent || backedOut || !isTauri()) return
    const reqId = ++pickReqRef.current
    void previewAgentImport(initialAgent)
      .then((p) => {
        if (pickReqRef.current !== reqId) return
        setPreview(p)
        setChosen(new Set(p.drafts.map((d) => d.name)))
        loggers.mcp.info("import.previewLoaded", { agent: initialAgent, count: p.drafts.length })
      })
      .catch((err) => {
        if (pickReqRef.current !== reqId) return
        setPicked(null)
        setBackedOut(true)
        loggers.mcp.error("import.previewFailed", err, { agent: initialAgent })
        toast.error(err instanceof Error ? err.message : String(err))
      })
    return () => {
      pickReqRef.current += 1
    }
  }, [open, initialAgent, backedOut])

  // When opened with a pre-targeted workspace cwd (from the Presets `.mcp.json`
  // auto-detection banner), load that project's `.mcp.json` preview immediately.
  useEffect(() => {
    if (!open || initialAgent || !initialProjectCwd || backedOut || !isTauri()) return
    const reqId = ++pickReqRef.current
    void previewProjectMcpImport(initialProjectCwd)
      .then((p) => {
        if (pickReqRef.current !== reqId) return
        if (!p.exists) {
          setPicked(null)
          setBackedOut(true)
          setProjectError(t("projectNotFound"))
          return
        }
        if (p.parseError) {
          setPicked(null)
          setBackedOut(true)
          setProjectError(t("projectParseError", { error: p.parseError }))
          return
        }
        setPreview({
          agent: "claude-code",
          exists: p.exists,
          parseError: p.parseError,
          drafts: p.drafts,
        })
        setChosen(new Set(p.drafts.map((d) => d.name)))
      })
      .catch((err) => {
        if (pickReqRef.current !== reqId) return
        setPicked(null)
        setBackedOut(true)
        setProjectError(err instanceof Error ? err.message : String(err))
      })
    return () => {
      pickReqRef.current += 1
    }
  }, [open, initialAgent, initialProjectCwd, backedOut, t])

  const onPickProject = async () => {
    const cwd = projectCwd.trim()
    if (!cwd || projectLoading) return
    const reqId = ++pickReqRef.current
    setProjectLoading(true)
    setProjectError(null)
    try {
      const p = await previewProjectMcpImport(cwd)
      if (pickReqRef.current !== reqId) return
      if (!p.exists) {
        setProjectError(t("projectNotFound"))
        return
      }
      if (p.parseError) {
        setProjectError(t("projectParseError", { error: p.parseError }))
        return
      }
      setBackedOut(false)
      setPicked("project")
      setPreview({
        agent: "claude-code",
        exists: p.exists,
        parseError: p.parseError,
        drafts: p.drafts,
      })
      setChosen(new Set(p.drafts.map((d) => d.name)))
    } catch (err) {
      if (pickReqRef.current !== reqId) return
      setProjectError(err instanceof Error ? err.message : String(err))
    } finally {
      if (pickReqRef.current === reqId) setProjectLoading(false)
    }
  }

  const slotsBy = new Map(slots.map((s) => [s.id, s]))
  const pickedSlot =
    activePicked && activePicked !== "project" ? (slotsBy.get(activePicked) ?? null) : null
  const pickedLabel =
    activePicked === "project" ? t("projectTitle") : (pickedSlot?.displayName ?? activePicked ?? "")

  const onConfirm = async () => {
    if (!activePicked || !preview) return
    setBusy(true)
    try {
      const filtered = preview.drafts.filter((d) => chosen.has(d.name))
      loggers.mcp.info("import.confirmStarted", {
        agent: activePicked,
        selected: filtered.length,
        strategy,
      })
      const result =
        activePicked === "project"
          ? await importFromProjectWithSelection(filtered, strategy)
          : await importFromAgentWithSelection(activePicked, filtered, strategy)
      loggers.mcp.info("import.completed", {
        agent: activePicked,
        created: result.created,
        updated: result.updated,
        skipped: result.skipped,
        errored: result.errored.length,
      })
      const parts: string[] = []
      if (result.created > 0) parts.push(t("created", { count: result.created }))
      if (result.updated > 0) parts.push(t("updated", { count: result.updated }))
      if (result.skipped > 0) parts.push(t("skipped", { count: result.skipped }))
      if (result.errored.length > 0) parts.push(t("errored", { count: result.errored.length }))
      toast.success(
        t("summary", {
          agent: pickedLabel,
          parts: parts.join(", ") || t("summaryNoChanges"),
        })
      )
      refreshAgentStatuses()
      onImported?.()
      handleOpenChange(false)
    } catch (err) {
      loggers.mcp.error("import.failed", err, { agent: activePicked })
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      {!isControlled && (
        <DialogTrigger asChild>
          {trigger ?? (
            <Button size="sm" variant="outline" disabled={!isTauri()}>
              <DownloadIcon className="mr-1.5 size-3.5" />
              {tRoot("importLabel")}
            </Button>
          )}
        </DialogTrigger>
      )}
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <ServerIcon className="size-4" />
            {t("title")}
          </DialogTitle>
          <DialogDescription>
            {activePicked == null ? t("pickAgent") : t("reviewing", { agent: pickedLabel })}
          </DialogDescription>
        </DialogHeader>

        {!isTauri() ? (
          <div className="rounded-md border border-dashed p-4 text-center text-xs text-muted-foreground">
            {t("desktopOnly")}
          </div>
        ) : activePicked == null ? (
          <div className="space-y-3">
            <div className="space-y-1.5 rounded-md border bg-muted/40 p-3">
              <Label className="text-xs font-medium">{t("projectTitle")}</Label>
              <div className="flex gap-2">
                <Input
                  value={projectCwd}
                  onChange={(e) => {
                    setProjectCwd(e.target.value)
                    if (projectError) setProjectError(null)
                  }}
                  placeholder={t("projectPlaceholder")}
                  className="h-8 font-mono text-xs"
                />
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  disabled={!projectCwd.trim() || projectLoading}
                  onClick={() => void onPickProject()}
                >
                  {projectLoading && <Loader2Icon className="mr-1.5 size-3.5 animate-spin" />}
                  {t("projectProbe")}
                </Button>
              </div>
              {projectError && <p className="text-[11px] text-destructive">{projectError}</p>}
            </div>
            <ScrollArea className="max-h-[45vh]">
              <div className="space-y-1 pr-3">
                {slots.length === 0 ? (
                  <SlotsLoading />
                ) : (
                  slots.map((slot) => (
                    <AgentSlotButton
                      key={slot.id}
                      slot={slot}
                      onClick={() => void onPick(slot.id)}
                    />
                  ))
                )}
              </div>
            </ScrollArea>
          </div>
        ) : (
          <PreviewStep
            slot={pickedSlot ?? null}
            preview={preview}
            chosen={chosen}
            setChosen={setChosen}
            strategy={strategy}
            setStrategy={setStrategy}
          />
        )}

        <DialogFooter className="gap-2">
          {activePicked != null && (
            <Button variant="ghost" size="sm" onClick={resetSelection}>
              {t("back")}
            </Button>
          )}
          <div className="flex-1" />
          <Button variant="ghost" size="sm" onClick={() => handleOpenChange(false)}>
            {t("cancel")}
          </Button>
          <Button
            size="sm"
            disabled={!activePicked || !preview || chosen.size === 0 || busy}
            onClick={() => void onConfirm()}
          >
            {busy ? t("importing") : t("importN", { count: chosen.size })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function SlotsLoading() {
  const t = useTranslations("mcp.import")
  return (
    <div className="flex items-center gap-2 p-4 text-xs text-muted-foreground">
      <Loader2Icon className="size-3.5 animate-spin" />
      {t("probing")}
    </div>
  )
}

function AgentSlotButton({ slot, onClick }: { slot: AgentSlot; onClick: () => void }) {
  const t = useTranslations("mcp.import")
  const disabled = !slot.exists || slot.draftCount === 0 || !!slot.parseError
  const countLabel =
    slot.draftCount === 1
      ? t("serversCountOne", { count: slot.draftCount })
      : t("serversCountOther", { count: slot.draftCount })
  return (
    <Button
      type="button"
      variant="outline"
      onClick={onClick}
      disabled={disabled}
      className={cn(
        "h-auto w-full justify-start gap-3 whitespace-normal bg-transparent p-3 text-left text-xs font-normal",
        !disabled && "hover:border-primary/40 hover:bg-accent",
        disabled && "opacity-50"
      )}
    >
      <div className="flex size-7 shrink-0 items-center justify-center rounded bg-muted">
        {slot.exists ? (
          <CheckCircle2Icon className="size-4 text-emerald-600" />
        ) : (
          <FolderXIcon className="size-4 text-muted-foreground" />
        )}
      </div>
      <div className="min-w-0 flex-1 space-y-0.5">
        <div className="flex items-center gap-2">
          <span className="font-medium">{slot.displayName}</span>
          {slot.exists && (
            <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
              {countLabel}
            </span>
          )}
          {!slot.exists && slot.path && (
            <span className="text-[10px] text-muted-foreground">{t("notDetected")}</span>
          )}
          {!slot.path && (
            <span className="text-[10px] text-muted-foreground">{t("unsupported")}</span>
          )}
        </div>
        {slot.path && (
          <p className="truncate font-mono text-[10px] text-muted-foreground">{slot.path}</p>
        )}
        {slot.parseError && <p className="text-[10px] text-destructive">{slot.parseError}</p>}
      </div>
    </Button>
  )
}

function PreviewStep({
  slot,
  preview,
  chosen,
  setChosen,
  strategy,
  setStrategy,
}: {
  slot: AgentSlot | null
  preview: AgentImportPreview | null
  chosen: Set<string>
  setChosen: (next: Set<string>) => void
  strategy: McpImportStrategy
  setStrategy: (s: McpImportStrategy) => void
}) {
  const t = useTranslations("mcp.import")
  if (!preview) {
    return <SlotsLoading />
  }
  if (preview.drafts.length === 0) {
    return (
      <div className="rounded-md border border-dashed p-4 text-center text-xs text-muted-foreground">
        {t("noEntries", { agent: slot?.displayName ?? "" })}
      </div>
    )
  }

  const toggle = (name: string) => {
    const next = new Set(chosen)
    if (next.has(name)) next.delete(name)
    else next.add(name)
    setChosen(next)
  }

  return (
    <div className="space-y-3">
      <ScrollArea className="max-h-[35vh] rounded-md border">
        <div className="divide-y">
          {preview.drafts.map((d) => (
            <label
              key={d.name}
              className="flex cursor-pointer items-center gap-3 p-2.5 transition-colors hover:bg-accent"
            >
              <Checkbox checked={chosen.has(d.name)} onCheckedChange={() => toggle(d.name)} />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="text-xs font-medium">{d.name}</span>
                  <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] uppercase text-muted-foreground">
                    {d.transport}
                  </span>
                </div>
                <p className="line-clamp-1 font-mono text-[10px] text-muted-foreground">
                  {summarizeServer(d) || t(d.transport === "stdio" ? "noCommand" : "noUrl")}
                </p>
              </div>
            </label>
          ))}
        </div>
      </ScrollArea>

      <div className="space-y-1 text-xs">
        <Label className="text-[10px] uppercase tracking-wider text-muted-foreground">
          {t("onCollision")}
        </Label>
        <RadioGroup
          value={strategy}
          onValueChange={(v) => setStrategy(v as McpImportStrategy)}
          className="grid grid-cols-1 gap-2 sm:grid-cols-3"
        >
          <StrategyChoice
            id="skip"
            value={strategy}
            label={t("strategySkip")}
            description={t("strategySkipDesc")}
          />
          <StrategyChoice
            id="overwrite"
            value={strategy}
            label={t("strategyOverwrite")}
            description={t("strategyOverwriteDesc")}
          />
          <StrategyChoice
            id="duplicate"
            value={strategy}
            label={t("strategyDuplicate")}
            description={t("strategyDuplicateDesc")}
          />
        </RadioGroup>
      </div>
    </div>
  )
}

function StrategyChoice({
  id,
  value,
  label,
  description,
}: {
  id: McpImportStrategy
  value: string
  label: string
  description: string
}) {
  const selected = value === id
  return (
    <label
      className={cn(
        "flex cursor-pointer items-start gap-2 rounded-md border p-2.5 text-xs transition-colors",
        selected ? "border-primary/40 bg-accent" : "hover:bg-accent/40"
      )}
    >
      <RadioGroupItem value={id} className="mt-0.5" />
      <div className="space-y-0.5">
        <div className="font-medium">{label}</div>
        <div className="text-[10px] text-muted-foreground">{description}</div>
      </div>
    </label>
  )
}

/**
 * Import only the user-checked drafts. Routes through the same conflict
 * strategy as `importFromAgent` (which we can't call directly because it
 * imports *every* draft from the file).
 */
async function importFromProjectWithSelection(
  drafts: import("@/lib/db/mcp-servers").McpImportDraft[],
  strategy: McpImportStrategy
) {
  const { bulkImportMcpServers, listMcpServers, updateMcpServer } =
    await import("@/lib/db/mcp-servers")
  const beforeIds =
    strategy === "duplicate" ? new Set((await listMcpServers()).map((server) => server.id)) : null
  const result = await bulkImportMcpServers(drafts, strategy, "project-import")
  const importedNames = new Set(drafts.map((d) => d.name))
  const all = await listMcpServers()
  for (const server of all) {
    const targeted = beforeIds ? !beforeIds.has(server.id) : importedNames.has(server.name)
    if (!targeted) continue
    const apps = { ...(server.appsEnabled ?? {}) }
    if (apps["claude-code"] === true) continue
    apps["claude-code"] = true
    await updateMcpServer(server.id, { appsEnabled: apps })
  }
  return result
}

async function importFromAgentWithSelection(
  agentId: AgentId,
  drafts: import("@/lib/db/mcp-servers").McpImportDraft[],
  strategy: McpImportStrategy
) {
  const { bulkImportMcpServers, listMcpServers, updateMcpServer } =
    await import("@/lib/db/mcp-servers")
  const beforeIds =
    strategy === "duplicate" ? new Set((await listMcpServers()).map((server) => server.id)) : null
  const result = await bulkImportMcpServers(drafts, strategy)
  const importedNames = new Set(drafts.map((d) => d.name))
  const all = await listMcpServers()
  for (const server of all) {
    // Under "duplicate", colliding drafts are created with suffixed names
    // (`${name}-imported`); tag newly created rows rather than mutating the
    // pre-existing colliding server.
    const targeted = beforeIds ? !beforeIds.has(server.id) : importedNames.has(server.name)
    if (!targeted) continue
    const apps = { ...(server.appsEnabled ?? {}) }
    if (apps[agentId] === true) continue
    apps[agentId] = true
    await updateMcpServer(server.id, { appsEnabled: apps })
  }
  return result
}
