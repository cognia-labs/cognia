"use client"

/**
 * HooksSection — settings panel for the `hooks` block of `~/.claude/settings.json`.
 *
 * Three scopes (User / Project / Local) map onto the three reader/writer pairs
 * in `lib/ai/agent/execution/claude-settings.ts`. Within a scope, the panel
 * groups every `HookEvent` by lifecycle category from the shared
 * `lib/ai/agent/execution/hooks/event-catalog.ts` (the single source of truth
 * shared with the chat hook-notice row). Each event hosts a list of `HookGroup`
 * editors.
 *
 * Layout is master–detail: the category-grouped event list is a sticky left
 * column on wide panes and collapses above the editor on narrow ones (container
 * queries on `@container/hooks-pane`). The section fills the settings frame
 * (registered in `FILL_HEIGHT_SECTIONS`) and owns its own scroll.
 *
 * Saving sends only the events whose groups changed, each against the groups
 * this panel read (ADR-0040): every other key of the file stays as it is on
 * disk, a disjoint change made elsewhere (the built-in toggles, Claude Code,
 * another window) is kept, and an event changed elsewhere since the read is
 * refused, so the panel offers a reload instead of overwriting it. Nothing can
 * be saved until the read for the current scope and folder has succeeded.
 */

import type { ComponentType } from "react"
import { useCallback, useEffect, useMemo, useState } from "react"
import { useTranslations } from "next-intl"
import { asRecord } from "@cognia/hooks-kernel/types"
import { useRouter, useSearchParams } from "next/navigation"
import {
  ActivityIcon,
  ListChecksIcon,
  MessagesSquareIcon,
  PlusIcon,
  RotateCcwIcon,
  SaveIcon,
  ShieldIcon,
  WebhookIcon,
  WrenchIcon,
  type LucideProps,
} from "lucide-react"
import { Surface } from "@/components/surface/surface"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { Skeleton } from "@/components/ui/skeleton"
import { useSettingsStore } from "@/stores/settings"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { SettingsEmptyState, SettingsToggle } from "@/components/settings/common/settings-section"
import { toast } from "@/components/ui/sonner"
import {
  hookEventPatches,
  isClaudeSettingsBusy,
  isClaudeSettingsConflict,
  patchClaudeSettings,
  readClaudeUserSettings,
  readClaudeProjectSettings,
  readClaudeLocalSettings,
} from "@/lib/ai/agent/execution/claude-settings"
import type { HookEvent, HookGroup, HooksConfig } from "@/lib/ai/agent/execution/hooks/types"
import { useActiveSessionLabel } from "@/hooks/chat/use-active-session-label"
import { useEffectiveCwd } from "@/hooks/chat/use-effective-cwd"
import {
  knownHookRuntimeCapabilities,
  type HookRuntimeCapabilities,
} from "@/lib/ai/agent/execution/hooks/runtime-capabilities"
import {
  HOOK_EVENTS,
  HOOK_EVENT_CATEGORIES,
  hookEventsByCategory,
  isDormantEvent,
  type HookEventCategory,
} from "@/lib/ai/agent/execution/hooks/event-catalog"
import { cn } from "@/lib/utils"
import { HookGroupEditor, useEditorRowKeys, validateMatcher } from "./hook-group-editor"
import { hasUnparsedFields, validateHandler } from "./hook-handler-form"
import { BuiltinHooksCard } from "./builtin-hooks-card"
import { HookCoverageNote } from "./hook-coverage-note"
import { hookRuntimeCapability } from "@/lib/ai/agent/execution/hooks/capabilities"
import { HookEventReach } from "./hook-event-reach"
import { HookPreviewPanel } from "./hook-preview"
import { createLogger } from "@cognia/logging"
import {
  CLAUDE_CODE_RELATED,
  RelatedSectionsStrip,
} from "@/components/settings/common/related-sections-strip"

const log = createLogger("settings.hooks")

type Scope = "user" | "project" | "local"

/** The outcome of the read for one scope and folder. */
type Loaded = { scope: Scope; cwd?: string; nonce: number } & (
  { status: "ready" } | { status: "failed"; detail: string }
)

// Per-category icon for the grouped event picker (purely presentational, so it
// lives here rather than in the pure-data catalog module).
const CATEGORY_ICONS: Record<HookEventCategory, ComponentType<LucideProps>> = {
  tools: WrenchIcon,
  session: MessagesSquareIcon,
  permissions: ShieldIcon,
  tasks: ListChecksIcon,
  lifecycle: ActivityIcon,
}

interface Props {
  /**
   * The folder whose project and local scopes are edited. Defaults to the
   * active conversation's effective folder — the one its turns run in, and
   * so the one whose project hooks they load.
   */
  cwd?: string
  runtimeCapabilities?: HookRuntimeCapabilities
}

// Settings files are hand-editable. Missing text fields can be filled in,
// but rewriting an event whose shape we cannot display would lose data.
function editableGroups(value: unknown): value is HookGroup[] {
  if (!Array.isArray(value)) return false
  const textFields = (row: Record<string, unknown>, fields: string[]) =>
    fields.every((key) => row[key] === undefined || typeof row[key] === "string")
  return value.every((entry: unknown) => {
    const group = asRecord(entry)
    if (
      !group ||
      !textFields(group, ["matcher", "agents", "toolKinds"]) ||
      !Array.isArray(group.hooks)
    )
      return false
    return group.hooks.every((item: unknown) => {
      const handler = asRecord(item)
      if (!handler || typeof handler.type !== "string") return false
      if (handler.if !== undefined && typeof handler.if !== "string") return false
      if (
        handler.onFailure !== undefined &&
        handler.onFailure !== "continue" &&
        handler.onFailure !== "block"
      )
        return false
      switch (handler.type) {
        case "command":
          return textFields(handler, ["command"])
        case "agent":
        case "prompt":
          return textFields(handler, ["prompt", "model"])
        case "mcp_tool":
          return textFields(handler, ["server", "tool"])
        case "plugin":
          return textFields(handler, ["pluginId", "hookId"])
        case "http":
        case "webhook": {
          const headers = asRecord(handler.headers)
          return (
            textFields(handler, ["url"]) &&
            (handler.headers === undefined ||
              (headers !== undefined &&
                !Array.isArray(headers) &&
                Object.values(headers).every((value) => typeof value === "string"))) &&
            (handler.allowedEnvVars === undefined ||
              (Array.isArray(handler.allowedEnvVars) &&
                handler.allowedEnvVars.every((value) => typeof value === "string")))
          )
        }
        default:
          return false
      }
    })
  })
}

function readDocument(value: unknown, revision = 0) {
  const hooks = asRecord(value ?? {})
  const initialDoc: HooksConfig = {}
  const invalidEvents = new Set<HookEvent>()
  for (const event of HOOK_EVENTS) {
    if (!hooks || Array.isArray(hooks)) invalidEvents.add(event)
    else if (hooks[event] !== undefined) {
      const groups = hooks[event]
      if (editableGroups(groups)) initialDoc[event] = groups
      else invalidEvents.add(event)
    }
  }
  return { draft: initialDoc, initialDoc, invalidEvents, revision }
}

const DEFAULT_RUNTIME_CAPABILITIES = knownHookRuntimeCapabilities("claude")

export function HooksSection({
  cwd: cwdProp,
  runtimeCapabilities = DEFAULT_RUNTIME_CAPABILITIES,
}: Props) {
  const { session: activeSession } = useActiveSessionLabel()
  const activeCwd = useEffectiveCwd(activeSession)
  const activeFolder = cwdProp ?? activeCwd ?? undefined
  const snapshotEnabled = useSettingsStore((s) => s.settings?.workspaceSnapshotEnabled === true)
  const saveSettings = useSettingsStore((s) => s.save)
  const t = useTranslations("settings.hooks")
  // Localized event labels / descriptions / category names live in the shared
  // `hooks` namespace (single catalog source), alongside the chat hook-notice.
  const tc = useTranslations("hooks")
  const router = useRouter()
  const searchParams = useSearchParams()
  const { provider, probed, runtimeVersion, events, handlerTypes } = runtimeCapabilities
  const version =
    runtimeVersion ??
    (provider === "claude" && !probed
      ? hookRuntimeCapability("claude-agent-sdk").version
      : undefined)
  const fires = (event: HookEvent) => !isDormantEvent(event) && events.includes(event)

  const [scope, setScope] = useState<Scope>("user")
  // Which scope and folder the draft was read from, or why that read failed.
  const [loaded, setLoaded] = useState<Loaded | null>(null)
  const [loadNonce, setLoadNonce] = useState(0)
  // Update drafts and the expected on-disk values together, including when
  // a save finishes after the user has already started another edit.
  const [{ draft, initialDoc, invalidEvents, revision }, setDocument] = useState(() =>
    readDocument({})
  )
  const [saving, setSaving] = useState(false)
  // A save was refused because the file changed elsewhere since the read.
  const [conflict, setConflict] = useState(false)
  // Compare only edited event lists. A malformed rule in a different event
  // never participates in the patch or prevents an unrelated repair.
  const changed = useMemo(() => {
    const events = new Set([...Object.keys(initialDoc), ...Object.keys(draft)] as HookEvent[])
    return [...events].filter((event) => {
      const groups = draft[event]
      return (
        groups !== initialDoc[event] &&
        (groups?.some((group) => group.hooks.some(hasUnparsedFields)) ||
          JSON.stringify(groups) !== JSON.stringify(initialDoc[event]))
      )
    })
  }, [draft, initialDoc])
  const dirty = changed.length > 0
  // User settings have no folder. A project or local draft belongs to the
  // folder it was read from until it is saved or discarded.
  const cwd =
    scope !== "user" && (dirty || saving) && loaded?.scope === scope ? loaded.cwd : activeFolder
  const readCwd = scope === "user" ? undefined : cwd
  const currentLoad =
    loaded?.scope === scope && loaded.cwd === readCwd && loaded.nonce === loadNonce ? loaded : null
  const ready = currentLoad?.status === "ready" && (scope === "user" || Boolean(cwd))
  const loadFailure = currentLoad?.status === "failed" ? currentLoad.detail : null
  // Pending scope tab awaiting confirmation because the draft is dirty.
  const [pendingScope, setPendingScope] = useState<Scope | null>(null)
  // Index of a just-added group in the active event, so its matcher autofocuses.
  const rows = useEditorRowKeys()
  const [autoFocusIdx, setAutoFocusIdx] = useState<number | null>(null)

  const activeEvent = useMemo<HookEvent>(() => {
    const param = searchParams?.get("hookTab")
    return (HOOK_EVENTS.find((e) => e === param) as HookEvent | undefined) ?? "PreToolUse"
  }, [searchParams])

  const selectEvent = useCallback(
    (evt: HookEvent) => {
      setAutoFocusIdx(null)
      const next = new URLSearchParams(searchParams?.toString() ?? "")
      next.set("hookTab", evt)
      router.replace(`?${next.toString()}`, { scroll: false })
    },
    [router, searchParams]
  )

  // Async load on cwd/scope change. setState only runs after the awaited read
  // resolves (and only when the effect hasn't been cancelled), which keeps
  // the `react-hooks/set-state-in-effect` rule happy.
  useEffect(() => {
    let cancelled = false
    const target = { scope, cwd: readCwd, nonce: loadNonce }
    void (async () => {
      try {
        const cwdValue = readCwd ?? ""
        const loaded =
          scope === "user"
            ? await readClaudeUserSettings()
            : scope === "project"
              ? cwdValue
                ? await readClaudeProjectSettings(cwdValue)
                : null
              : cwdValue
                ? await readClaudeLocalSettings(cwdValue)
                : null
        if (cancelled) return
        setDocument(readDocument(loaded?.hooks))
        setConflict(false)
        setLoaded({ ...target, status: "ready" })
      } catch (e) {
        if (cancelled) return
        log.error("load_failed", { scope, error: String(e) })
        setLoaded({ ...target, status: "failed", detail: String(e) })
      }
    })()
    return () => {
      cancelled = true
    }
  }, [readCwd, scope, loadNonce])

  // Read the file again, dropping unsaved edits (after a conflict, a failed
  // read, or when the user asks).
  const reload = useCallback(() => setLoadNonce((n) => n + 1), [])

  // Group-level validity gate for the Save button: an invalid matcher regex or
  // an un-runnable handler (empty command / bad URL) both block the save.
  const invalid = useMemo(() => {
    for (const event of changed) {
      const groups = draft[event] ?? []
      for (const g of groups) {
        if (validateMatcher(g.matcher) || validateMatcher(g.agents) || validateMatcher(g.toolKinds))
          return true
        for (const h of g.hooks) {
          if (validateHandler(h)) return true
        }
      }
    }
    return false
  }, [changed, draft])

  // Total configured groups across every event in the current scope.
  const totalGroups = useMemo(
    () => Object.values(draft).reduce((n, groups) => n + (groups?.length ?? 0), 0),
    [draft]
  )

  const setEventGroups = (event: HookEvent, groups: HookGroup[]) => {
    setDocument((prev) => {
      const next = { ...prev.draft }
      if (groups.length === 0) {
        // A stored [] and a missing event both mean no groups, but the
        // compare-and-swap must still use the exact value from disk.
        if (prev.initialDoc[event]?.length === 0) next[event] = prev.initialDoc[event]
        else delete next[event]
      } else {
        next[event] = groups
      }
      return { ...prev, draft: next }
    })
  }

  const addGroup = (event: HookEvent) => {
    const groups = [...(draft[event] ?? [])]
    groups.push({ matcher: "", hooks: [] })
    setEventGroups(event, groups)
    setAutoFocusIdx(groups.length - 1)
  }

  const updateGroup = (event: HookEvent, idx: number, next: HookGroup) => {
    const groups = [...(draft[event] ?? [])]
    groups[idx] = next
    setEventGroups(event, groups)
  }

  const removeGroup = (event: HookEvent, idx: number) => {
    const groups = draft[event] ?? []
    rows.removeKey(idx, groups.length)
    setEventGroups(
      event,
      groups.filter((_, i) => i !== idx)
    )
  }

  // Scope switch is guarded when there are unsaved edits — reloading a new
  // scope resets `draft`, so we confirm before discarding.
  const requestScope = (next: Scope) => {
    if (next === scope || saving) return
    if (dirty) {
      setPendingScope(next)
    } else {
      setAutoFocusIdx(null)
      setScope(next)
    }
  }

  const confirmScopeSwitch = () => {
    if (pendingScope) {
      revert()
      setScope(pendingScope)
    }
    setPendingScope(null)
  }

  const save = async () => {
    if (saving || !ready || invalid) return
    // The project and local tabs are disabled without a folder.
    if (scope !== "user" && !cwd) return
    const patches = hookEventPatches(initialDoc, structuredClone(draft))
    if (patches.length === 0) return
    setSaving(true)
    try {
      const result = await patchClaudeSettings({
        scope,
        cwd: scope === "user" ? null : cwd,
        patches,
      })
      // The file as written: this panel's events plus anything changed
      // elsewhere in the events it did not touch.
      const written = readDocument(result.settings.hooks, revision + 1)
      const hooks = written.initialDoc
      setDocument(({ draft: current }) => {
        if (current === draft) return written
        // Preserve any later keystrokes during the write, including unfinished JSON.
        const next = { ...hooks }
        const baseline = { ...hooks }
        const blocked = new Set(written.invalidEvents)
        for (const event of HOOK_EVENTS) {
          if (current[event] === draft[event]) continue
          blocked.delete(event)
          if (current[event]) next[event] = current[event]
          else delete next[event]
          // Only sent events used this write as their baseline. An edit to
          // another event still expects the value the editor actually saw.
          if (!changed.includes(event)) baseline[event] = initialDoc[event]
        }
        return { draft: next, initialDoc: baseline, invalidEvents: blocked, revision }
      })
      toast.success(t("saved"))
    } catch (e) {
      log.error("save_failed", { scope, error: String(e) })
      if (isClaudeSettingsConflict(e)) {
        setConflict(true)
      } else if (isClaudeSettingsBusy(e)) {
        toast.error(t("busy"))
      } else {
        toast.error(t("saveError", { detail: String(e) }))
      }
    } finally {
      setSaving(false)
    }
  }

  const revert = () => {
    // Restored rows may belong to a different command at the same position.
    setAutoFocusIdx(null)
    setDocument({ draft: initialDoc, initialDoc, invalidEvents, revision: revision + 1 })
  }

  const groupsForActive = draft[activeEvent] ?? []
  // Catalog is static; partition once per mount for the grouped event picker.
  const eventsByCategory = useMemo(() => hookEventsByCategory(), [])

  return (
    <div
      className="flex h-full min-h-0 w-full flex-1 flex-col overflow-hidden"
      data-testid="hooks-section"
    >
      {/* Header + action bar — always visible above the scrolling body. */}
      <div className="flex shrink-0 flex-wrap items-start justify-between gap-2 pb-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-semibold">{t("title")}</h2>
            <Badge variant="outline" className="text-[10px]" data-testid="hooks-runtime">
              {t("runtimeSummary", {
                provider: t(`providers.${provider}`),
                version: version ? ` ${version}` : "",
                count: events.length,
                source: t(probed ? "probed" : "declared"),
              })}
            </Badge>
            {totalGroups > 0 ? (
              <Badge variant="secondary" className="text-[10px]" data-testid="hooks-summary">
                {t("summary", { count: totalGroups })}
              </Badge>
            ) : null}
          </div>
          <p className="text-xs text-muted-foreground">{t("description")}</p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {dirty ? (
            <span
              className="flex items-center gap-1.5 text-xs font-medium text-amber-600 dark:text-amber-500"
              data-testid="hooks-unsaved"
            >
              <span className="size-1.5 rounded-full bg-current" aria-hidden />
              {t("unsaved")}
            </span>
          ) : null}
          <Button
            size="sm"
            variant="ghost"
            onClick={revert}
            disabled={!dirty || saving}
            data-testid="hooks-revert"
          >
            <RotateCcwIcon className="mr-1.5 size-3.5" />
            {t("revert")}
          </Button>
          <Button
            size="sm"
            onClick={save}
            disabled={!ready || !dirty || saving || invalid || conflict}
            data-testid="hooks-save"
          >
            <SaveIcon className="mr-1.5 size-3.5" />
            {saving ? t("saving") : t("save")}
          </Button>
        </div>
      </div>

      {conflict ? (
        <div
          className="mb-3 flex shrink-0 items-center justify-between gap-2 rounded-md border border-amber-500/40 bg-amber-500/5 p-3 text-xs"
          role="alert"
          data-testid="hooks-conflict"
        >
          <span>{t("conflict")}</span>
          <Button size="sm" variant="outline" onClick={reload} data-testid="hooks-conflict-reload">
            {t("reload")}
          </Button>
        </div>
      ) : null}

      {/* Keep actions visible while long lists and editors scroll independently. */}
      <div
        className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden pr-0.5 @container/hooks-pane"
        data-testid="hooks-settings-region"
      >
        <div className="max-h-[45%] shrink-0 space-y-3 overflow-y-auto">
          <RelatedSectionsStrip current="hooks" targets={CLAUDE_CODE_RELATED} />

          <SettingsToggle
            id="hooks-workspace-snapshot"
            label={t("workspaceSnapshot.label")}
            description={t("workspaceSnapshot.description")}
            checked={snapshotEnabled}
            onCheckedChange={(checked) => void saveSettings({ workspaceSnapshotEnabled: checked })}
          />

          <BuiltinHooksCard cwd={cwd} />

          <HookCoverageNote />

          <Tabs value={scope} onValueChange={(v) => requestScope(v as Scope)}>
            <TabsList>
              <TabsTrigger value="user" data-testid="scope-user" disabled={saving}>
                {t("scope.user")}
              </TabsTrigger>
              <TabsTrigger
                value="project"
                data-testid="scope-project"
                disabled={!activeFolder || saving}
              >
                {t("scope.project")}
              </TabsTrigger>
              <TabsTrigger
                value="local"
                data-testid="scope-local"
                disabled={!activeFolder || saving}
              >
                {t("scope.local")}
              </TabsTrigger>
            </TabsList>
          </Tabs>
          <p className="text-xs text-muted-foreground" data-testid="hooks-scope-folder">
            {cwd && cwd !== activeFolder
              ? t("scope.draftFolder", { path: cwd })
              : cwd
                ? t("scope.folder", { path: cwd })
                : t("scope.noFolder")}
          </p>
        </div>

        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden @3xl/hooks-pane:flex-row @3xl/hooks-pane:gap-4">
          {/* Left: category-grouped event list. */}
          <Surface
            aria-label={t("eventListLabel")}
            className={cn(
              "max-h-64 min-h-0 space-y-3 overflow-y-auto rounded-lg border border-transparent bg-muted/50 p-2",
              "@3xl/hooks-pane:h-full @3xl/hooks-pane:max-h-none @3xl/hooks-pane:w-60 @3xl/hooks-pane:shrink-0"
            )}
          >
            {HOOK_EVENT_CATEGORIES.map((cat) => {
              const CatIcon = CATEGORY_ICONS[cat]
              return (
                <div key={cat} className="space-y-1" data-testid={`event-category-${cat}`}>
                  <div className="flex items-center gap-1.5 px-1 text-[0.6875rem] font-medium uppercase tracking-wide text-muted-foreground">
                    <CatIcon className="size-3 shrink-0" aria-hidden />
                    {tc(`categories.${cat}`)}
                  </div>
                  <div className="grid grid-cols-2 gap-1 @xl/hooks-pane:grid-cols-3 @3xl/hooks-pane:grid-cols-1">
                    {eventsByCategory[cat].map((meta) => {
                      const evt = meta.event
                      const count = (draft[evt] ?? []).length
                      return (
                        <Button
                          key={evt}
                          variant={activeEvent === evt ? "secondary" : "ghost"}
                          size="sm"
                          onClick={() => selectEvent(evt)}
                          className="justify-start gap-1.5 text-xs"
                          data-testid={`event-tab-${evt}`}
                          data-active={activeEvent === evt ? "true" : "false"}
                        >
                          <span
                            className={cn(
                              "truncate",
                              !fires(evt) && "italic text-muted-foreground"
                            )}
                          >
                            {tc(`events.${evt}.label`)}
                          </span>
                          <span className="ml-auto flex shrink-0 items-center gap-1">
                            {!fires(evt) ? (
                              <span
                                className="size-1.5 rounded-full bg-muted-foreground/40"
                                title={t("noTriggerBadge")}
                                data-testid={`event-no-trigger-${evt}`}
                              />
                            ) : null}
                            {count > 0 ? (
                              <span className="rounded bg-primary/15 px-1 text-[10px]">
                                {count}
                              </span>
                            ) : null}
                          </span>
                        </Button>
                      )
                    })}
                  </div>
                </div>
              )
            })}
          </Surface>

          {/* Right: editor for the active event. */}
          <div className="min-h-0 min-w-0 flex-1 space-y-2 overflow-y-auto">
            {!fires(activeEvent) ? (
              <p
                className="rounded border border-dashed bg-muted/20 p-2 text-xs text-muted-foreground"
                data-testid="hooks-no-trigger-note"
              >
                {t("noTriggerNote")}
              </p>
            ) : null}

            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0 flex-1 basis-56 space-y-0.5">
                <h3 className="text-sm font-medium" data-testid="hooks-active-event">
                  {tc(`events.${activeEvent}.label`)}
                </h3>
                <p className="text-xs text-muted-foreground" data-testid="hooks-active-event-desc">
                  {tc(`events.${activeEvent}.desc`)}
                </p>
              </div>
              <Button
                size="sm"
                variant="outline"
                onClick={() => addGroup(activeEvent)}
                disabled={
                  !ready ||
                  invalidEvents.has(activeEvent) ||
                  !fires(activeEvent) ||
                  handlerTypes.length === 0
                }
                data-testid="hooks-add-group"
              >
                <PlusIcon className="mr-1 size-3.5" />
                {t("addGroup")}
              </Button>
            </div>

            <HookEventReach event={activeEvent} />
            <HookPreviewPanel event={activeEvent} cwd={cwd} />

            {loadFailure !== null ? (
              <div
                className="flex items-center justify-between gap-2 rounded-md border border-destructive/40 p-3 text-xs text-destructive"
                role="alert"
                data-testid="hooks-load-error"
              >
                <span>{t("loadError", { detail: loadFailure })}</span>
                <Button size="sm" variant="outline" onClick={reload}>
                  {t("reload")}
                </Button>
              </div>
            ) : scope !== "user" && !cwd ? (
              <p className="text-xs text-muted-foreground">{t("scope.noFolder")}</p>
            ) : !ready ? (
              <div className="space-y-2" data-testid="hooks-loading" aria-label={t("loading")}>
                <Skeleton className="h-4 w-64" />
                <Skeleton className="h-24 w-full" />
              </div>
            ) : invalidEvents.has(activeEvent) ? (
              <p role="alert" className="text-xs text-destructive">
                {t("invalidEvent")}
              </p>
            ) : groupsForActive.length === 0 ? (
              <div data-testid="hooks-empty">
                <SettingsEmptyState
                  icon={<WebhookIcon className="size-5" aria-hidden />}
                  title={t("noGroupsForEvent", { event: tc(`events.${activeEvent}.label`) })}
                />
              </div>
            ) : (
              groupsForActive.map((g, i) => (
                <HookGroupEditor
                  key={`${activeEvent}-${revision}-${rows.keyAt(i)}`}
                  value={g}
                  event={activeEvent}
                  userScope={scope === "user"}
                  autoFocus={i === autoFocusIdx}
                  onChange={(next) => updateGroup(activeEvent, i, next)}
                  onRemove={() => removeGroup(activeEvent, i)}
                  supportedHandlerTypes={fires(activeEvent) ? handlerTypes : []}
                />
              ))
            )}
          </div>
        </div>
      </div>

      <AlertDialog
        open={pendingScope !== null}
        onOpenChange={(open) => {
          if (!open) setPendingScope(null)
        }}
      >
        <AlertDialogContent data-testid="hooks-scope-confirm">
          <AlertDialogHeader>
            <AlertDialogTitle>{t("confirmSwitch.title")}</AlertDialogTitle>
            <AlertDialogDescription>{t("confirmSwitch.description")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel data-testid="hooks-scope-cancel">
              {t("confirmSwitch.cancel")}
            </AlertDialogCancel>
            <AlertDialogAction onClick={confirmScopeSwitch} data-testid="hooks-scope-discard">
              {t("confirmSwitch.discard")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

export default HooksSection
