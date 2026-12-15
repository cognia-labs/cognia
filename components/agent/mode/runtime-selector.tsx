"use client"

/**
 * Runtime chip, the one dropdown that answers "what will this turn run as":
 * Cognia's own runtime in the bundled sidecar, one of the configured External
 * Agents (Codex / Claude Code CLI / Gemini CLI / Cursor / any custom command),
 * or a configuration the paired host owns.
 *
 * It used to pick the runtime *kind* only, leaving the actual agent record to a
 * sibling selector parked in the composer's "..." overflow. Choosing "External
 * agent" therefore left the chip reading `External (none selected)`, a state
 * that cannot send a turn, and its only cure lived two clicks deep in a menu
 * nothing pointed at. Every runtime is now a row in one catalog
 * (`lib/ai/agent/runtime-catalog`), and the selection is one
 * `AgentRuntimeRef`, so one click picks the lane AND the target and the chip
 * can only ever name something able to run.
 *
 * Pairs with `<AgentModeSelector>` (Agent Modes, orthogonal to runtime).
 *
 * The panel is a `ResponsivePicker` over cmdk rather than a `DropdownMenu`, for
 * two reasons that only show up once someone actually configures agents. A
 * radio menu has no search, and this list is builtin + every local agent +
 * every configuration the paired host owns, which is a scroll of a dozen
 * near-identical rows on any real setup. And a menu anchored to a chip at the
 * bottom of a 375px screen opens into the keyboard, where the drawer branch of
 * the picker does not.
 *
 * cmdk owns highlight and filtering, so `aria-selected` on a row means "the
 * keyboard is on this one", NOT "this is the lane". The lane is `aria-current`
 * plus the tick, which is the same split `PickerRow` writes down.
 */

import { useCallback, useEffect, useMemo, useState } from "react"
import { useRouter } from "next/navigation"
import { useTranslations } from "next-intl"
import {
  BotIcon,
  ChevronDownIcon,
  PlugZapIcon,
  ServerCogIcon,
  SlidersHorizontalIcon,
  XIcon,
} from "lucide-react"
import {
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
} from "@/components/ui/command"
import { ResponsivePicker, PickerCheck } from "@/components/shared/responsive-picker"
import { Badge } from "@/components/ui/badge"
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { toast } from "@/components/ui/sonner"
import { BrandIcon } from "@/components/icons/brand-icon"
import { ConnectionStatusBadge } from "@/components/agent/external-agent/connection-status-badge"
import { useAgentConnectionStatus } from "@/hooks/agent/use-agent-connection-status"
import { AgentCredentialBadge } from "@/components/agent/external-agent/credential-status-badge"
import { ExternalAgentManager } from "@/components/agent/external-agent/manager"
import { cn } from "@/lib/utils"
import { isMobile } from "@/lib/capacitor/_shared"
import {
  ADD_EXTERNAL_AGENT_ROUTE,
  EXTERNAL_AGENTS_ROUTE,
} from "@/components/mobile/external-agents/routes"
import { useLaneRuntimeRef, useNewChatBaselineRuntimeRef } from "@/hooks/agent/use-lane-runtime-ref"
import { useProjectStore } from "@/stores/project/project-store"
import { useNewChatDraftStore } from "@/stores/chat/new-chat-draft-store"
import {
  chooseNewThreadRuntimeRef,
  chooseSessionRuntimeRef,
  fallbackBuiltinRuntimeRef,
} from "@/lib/agent/session-runtime-choice"
import { useAgentRuntimeCatalog } from "@/hooks/agent/use-agent-runtime-catalog"
import { selectExternalAgent } from "@/lib/agent/external-agent-selection"
import { ensureExternalAgentReady } from "@/lib/agent/ensure-external-agent-ready"
import { findRuntimeByKey, runtimeRefKey } from "@/lib/ai/agent/runtime-catalog/types"
import { SshWorkspaceHostGuidance } from "@/components/terminal/ssh-workspace/ssh-workspace-host-guidance"
import { useSessionExecutionContext } from "@/hooks/workspace/use-session-execution-context"
import { sshWorkspaceBindingOfContext } from "@/lib/terminal/ssh-workspace-binding"
import type { AgentRuntimeDescriptor, AgentRuntimeRef } from "@/lib/ai/agent/runtime-catalog/types"

interface Props {
  className?: string
  /** Disable the selector externally (e.g. while a turn is streaming). */
  disabled?: boolean
  /**
   * The conversation this chip belongs to. The lane is per session (ADR-0117's
   * split, extended to the runtime axis), so without it the chip would write
   * the app default and retarget every other conversation.
   */
  sessionId?: string
  /**
   * The row this chip sits on has run out of width — go glyph-only on EVERY
   * lane, not just the builtin one.
   *
   * The glyph-only form used to be decided by the runtime KIND: the builtin
   * lane never spelled its name, on any screen, because the label had once
   * cost a crowded status line the room it needed — while an external agent
   * always kept its name, so a long one still painted over the status cluster
   * on a narrow pane. Neither rule survives contact with the fold ladder: the
   * tooltip and the aria-label carry the wording in both states, so a dense
   * chip gives up the label and keeps the answer.
   */
  dense?: boolean
  /**
   * Controlled mode (ADR-0220): pick a lane for something other than a live
   * conversation — an agent's default runtime. The chip then reads and writes
   * nothing in the runtime stores: `selectedKey` (a `runtimeRefKey`) names the
   * marked row and `onSelectRuntime` receives the picked one. Absent, the chip
   * is the composer's session/app-default selector exactly as before.
   */
  controlled?: {
    selectedKey: string | undefined
    onSelectRuntime: (row: AgentRuntimeDescriptor) => void
    /**
     * A first row meaning "no choice of my own" (follow the app default).
     * `active` marks it; picking it calls `onSelect`.
     */
    defaultOption?: { label: string; description?: string; active: boolean; onSelect: () => void }
    /** Trigger label when the selected key names no row here (a removed agent). */
    unavailableLabel?: string
  }
  /** `chip` is the composer's compact trigger; `field` is a full-width form control. */
  variant?: "chip" | "field"
}

export function AgentRuntimeSelector({
  className,
  dense = false,
  disabled,
  sessionId,
  controlled,
  variant = "chip",
}: Props) {
  const t = useTranslations("agentRuntime")
  const tExternal = useTranslations("externalAgent")
  const tHostConfigs = useTranslations("externalAgent.hostConfigs")
  const tCommon = useTranslations("common")
  const [open, setOpen] = useState(false)
  const [manageOpen, setManageOpen] = useState(false)

  const runtimeRef = useLaneRuntimeRef(sessionId)
  // What the welcome starts on with no engine pick: its character's default
  // runtime, else the workspace's next lane.
  const defaultLane = useNewChatBaselineRuntimeRef()
  const draftLane = useNewChatDraftStore((s) => s.draft.runtimeRef)
  const characterLane = useNewChatDraftStore((s) => s.draft.characterRuntimeRef)
  const setNewChatDraft = useNewChatDraftStore((s) => s.setNewChatDraft)
  const activeProjectId = useProjectStore((s) => s.activeProjectId)

  // A conversation's pick goes onto its row and becomes its workspace's next
  // lane. With no conversation (the new-chat surface) the pick is the welcome
  // draft's (ADR-0270 §7): it seeds the conversation the first send starts,
  // and leaves every later one on the default; a pick of what the welcome
  // would start on anyway is no pick.
  const setRuntimeRef = useCallback(
    (ref: AgentRuntimeRef) => {
      if (!sessionId) {
        setNewChatDraft({
          runtimeRef: runtimeRefKey(ref) === runtimeRefKey(defaultLane) ? undefined : ref,
        })
        return
      }
      void chooseSessionRuntimeRef(sessionId, ref, { rememberForProject: true }).catch(
        (error: unknown) => console.warn("saving the conversation's runtime failed", error)
      )
    },
    [sessionId, defaultLane, setNewChatDraft]
  )

  const {
    runtimes: catalogRuntimes,
    selected: catalogSelected,
    configuredExternalCount,
  } = useAgentRuntimeCatalog(sessionId)
  // A conversation bound to a lightweight SSH workspace (ADR-0082 D1.2) runs
  // on the built-in engine only: its remote tools and the grant that removes
  // the local ones are that runtime's, and an external CLI or a Host
  // configuration would work somewhere else entirely. Their rows stay listed,
  // blocked with the reason, and a lane already on one is repaired below
  // like any settled block.
  const sshBinding = sshWorkspaceBindingOfContext(useSessionExecutionContext(sessionId))
  const sshBlockedReason = sshBinding ? t("sshWorkspaceBuiltinOnly") : null
  const runtimes = useMemo(
    () =>
      sshBlockedReason
        ? catalogRuntimes.map((row) =>
            row.group === "builtin"
              ? row
              : { ...row, blockedReason: sshBlockedReason, blockTransient: false }
          )
        : catalogRuntimes,
    [catalogRuntimes, sshBlockedReason]
  )
  const sessionSelected = catalogSelected
    ? (findRuntimeByKey(runtimes, catalogSelected.key) ?? catalogSelected)
    : undefined
  const selected = controlled
    ? controlled.selectedKey
      ? findRuntimeByKey(runtimes, controlled.selectedKey)
      : undefined
    : sessionSelected

  const externalRows = runtimes.filter((row) => row.group === "external")
  const hostRows = runtimes.filter((row) => row.group === "host")
  // Nothing to manage yet, on either side: the entry reads as "add" and, on a
  // phone, goes straight to choosing an agent.
  const nothingConfigured = configuredExternalCount === 0 && hostRows.length === 0
  const router = useRouter()
  // A phone manages agents on the Host, full screen, under /me. The desktop
  // manager dialog configures this device's own store, which a phone cannot
  // run from, and was a desktop layout squeezed into a phone-width modal.
  const [phone] = useState(() => isMobile())

  // A persisted selection outlives the agent that justified it: the agent gets
  // deleted, disabled, or its plugin adapter unregisters, and the composer is
  // left on a lane that cannot dispatch. Fall back to the builtin runtime
  // rather than picking a replacement, because inventing a different agent for
  // the user is a worse surprise than landing back on the default.
  //
  // Only for a block that has actually SETTLED. This chip is always mounted and
  // its state hydrates synchronously from localStorage, while a plugin's
  // protocol adapter registers asynchronously during plugin-manager bootstrap,
  // so at first render every plugin-contributed agent reads as blocked.
  // Persisting the fallback there rewrote the user's chosen agent to the
  // default on every restart, and the registry tick that follows only
  // re-renders: it never restored the selection.
  //
  // A LOCAL agent with no row at all is also settled: the agent was deleted,
  // and the local list is authoritative right now. Disabled agents retain a
  // blocked row and follow the settled-block path. A HOST selection with no row is not, because the
  // host configuration list loads asynchronously and a valid selection has no
  // row during its first frames.
  // A controlled chip names a stored default, not a live lane: a missing target
  // is shown as unavailable and left for the person to change, never rewritten.
  const missingLocalAgent = !controlled && runtimeRef.kind === "external" && !selected
  const settledBlock = !controlled && !!selected?.blockedReason && selected.blockTransient !== true
  const needsFallback = missingLocalAgent || settledBlock
  // A repair this device makes on its own: not a pick, so it is neither the
  // workspace's next lane nor news for the paired Host.
  // On the welcome a broken draft pick is simply dropped, which shows the
  // default again, and so is a character's runtime that went away since it
  // was picked (the first send would not start there either); a broken
  // default is repaired as before.
  useEffect(() => {
    if (!needsFallback) return
    const fallback = fallbackBuiltinRuntimeRef()
    if (!sessionId) {
      if (draftLane) return setNewChatDraft({ runtimeRef: undefined })
      if (characterLane) return setNewChatDraft({ characterRuntimeRef: undefined })
      return chooseNewThreadRuntimeRef(fallback, activeProjectId)
    }
    void chooseSessionRuntimeRef(sessionId, fallback, { local: true }).catch((error: unknown) =>
      console.warn("repairing the conversation's runtime failed", error)
    )
  }, [needsFallback, sessionId, activeProjectId, draftLane, characterLane, setNewChatDraft])

  const onDefaultOption = controlled?.defaultOption?.active === true
  const onBuiltin = controlled
    ? !onDefaultOption && selected?.group === "builtin"
    : runtimeRef.kind === "builtin"
  const value = controlled
    ? onDefaultOption
      ? DEFAULT_OPTION_VALUE
      : (selected?.key ?? controlled.selectedKey ?? "")
    : (selected?.key ?? "")
  const Icon = onBuiltin || onDefaultOption ? BotIcon : PlugZapIcon
  const label = onDefaultOption
    ? (controlled?.defaultOption?.label ?? t("cogniaAgent"))
    : onBuiltin
      ? t(selected?.nameKey ?? "claudeCode")
      : controlled
        ? (selected?.name ?? controlled.unavailableLabel ?? t("externalUnconfigured"))
        : // The cached host label covers the frames before the host list resolves,
          // where the descriptor does not exist yet but the selection is valid.
          (selected?.name ??
          (runtimeRef.kind === "host" ? runtimeRef.name : undefined) ??
          t("externalUnconfigured"))
  // Off the default lane the agent's NAME is the whole point of the chip, so
  // it is spelled out while there is room. Once `dense` says there is not,
  // every lane goes glyph-only — a long external agent name ellipsizing to
  // "Def…" teaches less than the plug icon plus its tooltip, and it cannot
  // spill past its box. The tooltip and the aria-label carry the wording in
  // both states, so nothing is only visual.
  const namesAChoice = !dense || variant === "field"

  const handleValueChange = (next: string) => {
    if (next === DEFAULT_OPTION_VALUE && controlled?.defaultOption) {
      setOpen(false)
      controlled.defaultOption.onSelect()
      return
    }
    const row = runtimes.find((candidate) => candidate.key === next)
    // cmdk will not fire `onSelect` for a disabled item, but the guard stays:
    // it is the same guard the menu had, and it is what makes a blocked row
    // inert to a programmatic select too.
    if (!row || row.blockedReason) return
    setOpen(false)
    if (controlled) {
      controlled.onSelectRuntime(row)
      return
    }
    // `selectExternalAgent` writes the external-agent store too, which is what
    // keeps the manager's idea of "active" and chat dispatch's idea of "which
    // agent" the same thing. It only retargets an already-external lane, so the
    // ref write below is what actually switches lanes.
    if (row.ref.kind === "external") {
      selectExternalAgent(row.ref.agentId)
      // Picking an agent says the next turn runs there, so it has to be able
      // to. A configured agent that was never connected used to be selectable
      // with nothing saying the lane could not dispatch, and the first send
      // reached the manager's adapter map and came back `Agent not found`.
      //
      // Not awaited, because the menu closes now. But the answer is not
      // dropped either: the report is recorded against the agent, and the one
      // place that draws those reports is the Manage Agents panel, which is
      // not where this user is standing. A failure here has to say so here.
      // `unknown-agent` is the exception, and only because the fallback effect
      // above is already moving the lane back to the built-in runtime.
      void ensureExternalAgentReady(row.ref.agentId).then((readiness) => {
        if (readiness.ok || readiness.reason === "unknown-agent") return
        toast.error(tExternal("failure.connect"), { description: readiness.detail })
      })
    }
    setRuntimeRef(row.ref)
  }

  /**
   * A filter earns its row only once the list is long enough to scroll.
   *
   * Builtin alone, or builtin plus one agent, fits in view and a search box
   * there is a control that can only ever hide something.
   */
  const showSearch = runtimes.length >= SEARCH_THRESHOLD

  return (
    <>
      {/*
        `TooltipTrigger` sits INSIDE the picker's trigger slot, so the picker's
        trigger clones it and it clones the button: one DOM node carrying both
        behaviours. `TooltipContent` is a sibling of the picker because Radix
        pairs them through context, not through the tree.
      */}
      <Tooltip>
        <ResponsivePicker
          open={open}
          onOpenChange={setOpen}
          title={t("label")}
          description={t("tooltip")}
          align="start"
          side={variant === "field" ? "bottom" : "top"}
          contentClassName="w-80"
          testId="agent-runtime-panel"
          trigger={
            <TooltipTrigger asChild>
              <button
                type="button"
                disabled={disabled}
                className={cn(
                  variant === "field"
                    ? "flex h-9 w-full min-w-0 items-center gap-2 rounded-md border border-input bg-transparent px-3 text-sm shadow-(--elevation-1) outline-none transition-colors hover:bg-muted/40 focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50"
                    : "inline-flex h-7 min-w-0 items-center gap-1.5 rounded-lg border border-transparent bg-muted/35 px-2 text-[11px] text-muted-foreground outline-none transition-colors hover:border-border/70 hover:bg-muted/70 hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50",
                  className,
                  // Glyph-only on the default runtime: square it up so it reads
                  // as a peer of the other icon-sized status controls rather
                  // than a chip with a missing label. After `className` so the
                  // host's chip padding doesn't re-inflate the square.
                  !namesAChoice && "w-7 justify-center px-0"
                )}
                aria-label={`${t("ariaLabel")}: ${label}`}
                data-testid="agent-runtime-trigger"
                data-labelled={namesAChoice || undefined}
              >
                <Icon className="size-3.5 shrink-0" />
                {namesAChoice ? (
                  <>
                    {/* Same weight as every other chip on the row: a bold runtime
                        name read as the row's heading rather than as one of its
                        answers. */}
                    <span
                      className={cn("min-w-0 truncate", variant === "field" && "flex-1 text-left")}
                    >
                      {label}
                    </span>
                    <ChevronDownIcon className="size-3 shrink-0 opacity-60" />
                  </>
                ) : null}
              </button>
            </TooltipTrigger>
          }
        >
          {showSearch ? <CommandInput placeholder={t("searchPlaceholder")} /> : null}
          <CommandList>
            <CommandEmpty>{t("noMatches")}</CommandEmpty>

            <CommandGroup heading={t("label")}>
              {controlled?.defaultOption ? (
                <CommandItem
                  value={`${DEFAULT_OPTION_VALUE} ${controlled.defaultOption.label}`}
                  onSelect={() => handleValueChange(DEFAULT_OPTION_VALUE)}
                  data-testid="runtime-default-option"
                  aria-current={controlled.defaultOption.active || undefined}
                  className="items-start gap-2 px-2 py-2"
                >
                  <BotIcon className="size-4 shrink-0" />
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate text-sm">{controlled.defaultOption.label}</span>
                    {controlled.defaultOption.description ? (
                      <span className="text-[11px] text-muted-foreground">
                        {controlled.defaultOption.description}
                      </span>
                    ) : null}
                  </span>
                  <PickerCheck active={controlled.defaultOption.active} />
                </CommandItem>
              ) : null}
              {runtimes
                .filter((row) => row.group === "builtin")
                .map((row) => (
                  <RuntimeOption
                    key={row.key}
                    row={row}
                    active={value === row.key}
                    onSelect={handleValueChange}
                    testId={`runtime-${row.key}`}
                    media={<BotIcon className="size-4 shrink-0" />}
                    name={t(row.nameKey ?? "claudeCode")}
                    // One row per engine: the thread keeps the engine it is
                    // on whatever model it picks (ADR-0268 §9).
                    detail={t(row.descriptionKey ?? "engineClaudeAgentSdk")}
                  />
                ))}
            </CommandGroup>

            {sshBinding ? (
              <div className="px-2 py-1.5" data-testid="runtime-ssh-workspace-guidance">
                <SshWorkspaceHostGuidance binding={sshBinding} capability="externalClis" />
              </div>
            ) : null}

            {externalRows.length > 0 ? (
              <>
                <CommandSeparator />
                <CommandGroup heading={tExternal("externalAgents")}>
                  {externalRows.map((row) => (
                    <RuntimeOption
                      key={row.key}
                      row={row}
                      active={value === row.key}
                      onSelect={handleValueChange}
                      testId={`runtime-external-${agentId(row)}`}
                    />
                  ))}
                </CommandGroup>
              </>
            ) : null}

            {/* Agents the paired host owns. A separate group, not merged with
                the local rows: a local agent runs where this shell can spawn a
                process, and on a browser that is nowhere, so presenting the two
                as interchangeable would be the misleading part. Only ready,
                enabled configurations appear. The rest are actionable on the
                settings page, not here. */}
            {hostRows.length > 0 ? (
              <>
                <CommandSeparator />
                <CommandGroup heading={tHostConfigs("title")}>
                  {hostRows.map((row) => (
                    <RuntimeOption
                      key={row.key}
                      row={row}
                      active={value === row.key}
                      onSelect={handleValueChange}
                      testId={`runtime-${row.key}`}
                    />
                  ))}
                </CommandGroup>
              </>
            ) : null}

            <CommandSeparator />
            {/*
              `forceMount` on the actions, because a search that matches no
              agent is exactly when the user needs the one that adds an agent.
              Without it the filter would hide the only way out of an empty
              list.
            */}
            <CommandGroup forceMount>
              {/* Keep configuration guidance beside the management action. */}
              {externalRows.length === 0 ? (
                <p className="px-2 py-1.5 text-[10px] text-muted-foreground">
                  {t("externalEmpty")}
                </p>
              ) : null}

              <CommandItem
                forceMount
                value="manage-agents"
                onSelect={() => {
                  // Close FIRST. On a phone this picker is a Drawer, and a
                  // Drawer unmounts its children, so a dialog opened before the
                  // close would be torn down by it.
                  setOpen(false)
                  if (phone) {
                    router.push(
                      nothingConfigured ? ADD_EXTERNAL_AGENT_ROUTE : EXTERNAL_AGENTS_ROUTE
                    )
                  } else {
                    setManageOpen(true)
                  }
                }}
                className="gap-2"
                data-testid="runtime-manage-agents"
              >
                <SlidersHorizontalIcon className="size-4" />
                {/* Same dialog either way, but "Manage" reads as housekeeping
                    to someone who has nothing to manage yet. */}
                {nothingConfigured ? t("addExternalAgent") : tExternal("manageAgents")}
              </CommandItem>
            </CommandGroup>
          </CommandList>
        </ResponsivePicker>
        <TooltipContent side="top">{t("tooltip")}</TooltipContent>
      </Tooltip>

      {/* Mounted OUTSIDE the picker, not inside it: the row that opens this
          closes the picker, and on a phone that unmounts the picker's subtree. */}
      <Dialog open={manageOpen} onOpenChange={setManageOpen}>
        <DialogContent
          // Landscape and fixed-height on purpose: a roster column beside the
          // selected agent's tabs needs the width, and a dialog that grew and
          // shrank with each tab made the header jump while switching.
          className="flex h-[min(46rem,calc(100dvh-2rem))] flex-col gap-0 overflow-hidden p-4 sm:max-w-5xl sm:p-6"
          // The default open-focus lands on the body's first control — the
          // Refresh button — and its tooltip pops the instant the dialog
          // appears. Leave focus on the content instead.
          onOpenAutoFocus={(event) => event.preventDefault()}
          // The body's header row owns the close control (`headerActions`
          // below), so the corner-floating default would duplicate it.
          showCloseButton={false}
        >
          <DialogHeader className="sr-only">
            <DialogTitle>{tExternal("manageAgents")}</DialogTitle>
          </DialogHeader>
          <ExternalAgentManager
            className="min-h-0 flex-1"
            onOpenedInChat={() => setManageOpen(false)}
            onOpenedInTerminal={() => setManageOpen(false)}
            headerActions={
              <DialogClose asChild>
                <Button variant="ghost" size="icon-sm" aria-label={tCommon("close")}>
                  <XIcon className="size-4" />
                </Button>
              </DialogClose>
            }
          />
        </DialogContent>
      </Dialog>
    </>
  )
}

/** The controlled chip's "follow the app default" row; never a `runtimeRefKey`. */
const DEFAULT_OPTION_VALUE = "__app-default__"

/**
 * Above this many rows the list stops fitting in view and a filter starts
 * paying for itself. Builtin plus a couple of agents does not.
 */
const SEARCH_THRESHOLD = 5

/** The agent id behind an external row, for the row's stable test id. */
function agentId(row: AgentRuntimeDescriptor): string {
  return row.ref.kind === "external" ? row.ref.agentId : row.key
}

/**
 * One selectable runtime: the built-in lane, a local agent, or a host
 * configuration.
 *
 * `media`, `name` and `detail` are overridable because the built-in row is not
 * an agent record. It has a translated name and an engine line rather than a
 * brand mark, a protocol badge and a connection status. Everything else about
 * the row is identical, so it is one component rather than two that drift.
 *
 * `aria-current`, not `aria-selected`: cmdk owns the latter and uses it for
 * keyboard highlight, so a row would claim to be the active lane merely
 * because the arrow keys were resting on it.
 */
function RuntimeOption({
  row,
  active,
  onSelect,
  testId,
  media,
  name,
  detail,
}: {
  row: AgentRuntimeDescriptor
  active: boolean
  onSelect: (key: string) => void
  testId: string
  media?: React.ReactNode
  name?: string
  detail?: string
}) {
  const blocked = !!row.blockedReason
  const displayName = name ?? row.name ?? row.key
  return (
    <CommandItem
      // Every string the row shows that identifies it, so typing the agent's
      // name, its lane or its protocol all find it.
      value={`${row.key} ${displayName} ${row.protocolLabel ?? ""}`}
      disabled={blocked}
      onSelect={() => onSelect(row.key)}
      data-testid={testId}
      data-value={row.key}
      aria-current={active || undefined}
      // cmdk only emits `aria-disabled` when disabled. Stating both keeps a row
      // that is merely warning distinguishable from one that is refusing.
      aria-disabled={blocked}
      className="items-start gap-2 px-2 py-2"
    >
      {media ??
        (row.group === "host" ? (
          <ServerCogIcon className="size-4 shrink-0" />
        ) : (
          <BrandIcon
            id={row.brandId ?? row.name ?? row.key}
            label={row.name ?? row.key}
            size={16}
            className="shrink-0"
          />
        ))}
      <div className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-sm">{displayName}</span>
        {detail ? <span className="text-[10px] text-muted-foreground">{detail}</span> : null}
        <span className="mt-0.5 flex flex-wrap items-center gap-1 empty:hidden">
          {row.protocolLabel ? (
            <Badge variant="outline" className="h-4 px-1 text-[10px]">
              {row.protocolLabel}
            </Badge>
          ) : null}
          {row.ref.kind === "external" ? <ExternalAgentStatus agentId={row.ref.agentId} /> : null}
          {/* Signed in, or connected to nothing? The probe already ran on
              connect; this is the first place it is shown where the choice is
              actually made. Self-hides for an agent with no credential probe. */}
          {row.ref.kind === "external" ? (
            <AgentCredentialBadge agentId={row.ref.agentId} className="h-4 px-1.5" />
          ) : null}
        </span>
        {row.blockedReason || row.warning ? (
          <span className="mt-0.5 line-clamp-2 text-[10px] text-amber-600 dark:text-amber-400">
            {row.blockedReason ?? row.warning}
          </span>
        ) : null}
      </div>
      <PickerCheck active={active} />
    </CommandItem>
  )
}

/** Live connection state for one row, subscribed per-agent to avoid re-rendering
 *  the whole list on an unrelated agent's status change. */
function ExternalAgentStatus({ agentId }: { agentId: string }) {
  const status = useAgentConnectionStatus(agentId)
  return <ConnectionStatusBadge status={status} className="h-4 px-1.5 text-[10px]" />
}

export default AgentRuntimeSelector
