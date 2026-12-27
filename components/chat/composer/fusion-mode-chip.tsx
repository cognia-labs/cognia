"use client"

// Composer chip for the Router + Fusion run mode of this conversation
// (ADR-0188): Auto, Direct, Cascade or Panel.
//
// Cascade and Panel ask for a verified run explicitly, and the answer appears
// once it is checked; they need Router + Fusion on, not chat routing. On
// Cognia's loop the roles are provider calls with no agent tools; on a Claude
// Code or Codex thread each role is one read-only turn of that engine
// (ADR-0268 R4). Auto is an ordinary turn, which chat routing (the chat
// surface) routes as a direct run and may answer with a cascade or panel rule
// the person approved; Direct pins that direct run, so it is offered only
// where it differs from Auto: chat routing on, on Cognia's loop. The choice is
// remembered per conversation on this device.
//
// Renders nothing while Router + Fusion is off, and wherever the send path
// would ignore the choice: another external agent, a paired Host's
// configuration, or a shell other than the desktop app never routes a chat
// turn through Router + Fusion. A paused surface keeps the chip, flagged,
// because an explicit cascade or panel is refused rather than quietly answered
// by an ordinary turn.

import { useTranslations } from "next-intl"
import { AlertTriangle, Route } from "lucide-react"

import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import type { AgentRuntimeRef } from "@/lib/ai/agent/runtime-catalog/types"
import { resolveCollaborationCapability } from "@/lib/router-fusion/gate/collab-capability"
import { routerFusionExplicitGate, routerFusionGate } from "@/lib/router-fusion/gate/feature-gate"
import { fusionRoleLaneOf } from "@/lib/router-fusion/gate/thread-engine-lane"
import { isTauri } from "@/lib/tauri"
import { cn } from "@/lib/utils"
import { COMPOSER_TOOLBAR_GLYPH } from "@/lib/chat/composer-skin"
import {
  CHAT_FUSION_MODES,
  isChatFusionMode,
  useChatFusionMode,
  useChatFusionModeStore,
} from "@/stores/chat/fusion-mode-store"
import { useExternalAgentStore } from "@/stores/agent/external-agent-store"
import { useSettingsStore } from "@/stores/settings"
import type { ChatSession } from "@cognia/agent-config-types"

interface FusionModeChipProps {
  session: ChatSession | null
  /** The lane the conversation's next turn runs on (`fusionRoleLaneOf` decides whether it takes the choice). */
  runtime: AgentRuntimeRef
  /** Disable interaction while a turn is in flight. */
  disabled?: boolean
  className?: string
  /**
   * Icon-only form for a toolbar that has run out of label room. A non-auto
   * mode still reads through the aria-label and the amber flag; the word is
   * the only thing given up. Set by the toolbar's fold tier.
   */
  glyph?: boolean
}

export function FusionModeChip({
  session,
  runtime,
  disabled,
  className,
  glyph,
}: FusionModeChipProps) {
  const t = useTranslations("routerFusion.modePicker")
  const gate = useSettingsStore((state) => routerFusionExplicitGate(state.settings, "chat"))
  const chatRouting = useSettingsStore(
    (state) => routerFusionGate(state.settings, "chat") !== "off"
  )
  const routerFusionSwitches = useSettingsStore((state) => state.settings?.routerFusion)
  const stored = useChatFusionMode(session?.id)
  const setMode = useChatFusionModeStore((state) => state.setMode)
  const externalProtocol = useExternalAgentStore((state) =>
    runtime.kind === "external" ? state.agents[runtime.agentId]?.protocol : undefined
  )
  const roleLane = fusionRoleLaneOf(runtime, externalProtocol)

  if (gate === "off" || !session?.id || !roleLane || !isTauri()) return null
  if (session.kind === "workflow-editor") return null
  const sessionId = session.id
  const tripped = gate === "tripped"
  const offersDirect = chatRouting && roleLane === "providers"
  const collabCap = resolveCollaborationCapability(roleLane, routerFusionSwitches)
  const options = CHAT_FUSION_MODES.filter((option) => {
    if (option === "direct") return offersDirect
    if (option === "advisor") return collabCap.advisorAvailable
    if (option === "plan_execute") return collabCap.planExecuteAvailable
    return true
  })
  // A stored choice that is not offered on the current lane or routing state
  // runs as Auto, so read it as Auto rather than displaying an unavailable mode.
  const mode = options.includes(stored) ? stored : "auto"
  // What Auto is on this thread: routed only on Cognia's loop with chat
  // routing on; on an engine thread it is the engine's own turn.
  const autoDesc =
    roleLane === "claude-code"
      ? t("autoDescClaudeCode")
      : roleLane === "codex"
        ? t("autoDescCodex")
        : chatRouting
          ? t("autoDesc")
          : t("autoDescOrdinary")
  const label = t(mode)

  return (
    <DropdownMenu>
      <Tooltip>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={disabled}
              aria-label={t("aria", { mode: label })}
              data-testid="fusion-mode-chip"
              data-mode={mode}
              // Tone and glyph geometry after the host's chip class, which
              // would otherwise mute the tripped warning (it survived only in
              // dark mode, through `dark:`) and re-pad the glyph square.
              className={cn(
                "gap-1",
                className,
                tripped && mode !== "auto" && "text-warning hover:text-warning",
                glyph && COMPOSER_TOOLBAR_GLYPH
              )}
            >
              {tripped && mode !== "auto" ? (
                <AlertTriangle className="size-3.5 shrink-0" aria-hidden />
              ) : (
                <Route className="size-3.5 shrink-0 opacity-70" aria-hidden />
              )}
              {/* Label only when not the default, like the other shape chips. */}
              {mode !== "auto" && !glyph ? <span className="truncate">{label}</span> : null}
            </Button>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent side="top">{t("aria", { mode: label })}</TooltipContent>
      </Tooltip>
      <DropdownMenuContent align="start" side="top" className="w-72" data-testid="fusion-mode-menu">
        <DropdownMenuLabel className="text-xs">{t("title")}</DropdownMenuLabel>
        <DropdownMenuRadioGroup
          value={mode}
          onValueChange={(value) => {
            if (isChatFusionMode(value)) setMode(sessionId, value)
          }}
        >
          {options.map((option) => (
            <DropdownMenuRadioItem
              key={option}
              value={option}
              data-testid={`fusion-mode-${option}`}
              className="items-start py-1.5"
            >
              <div className="flex min-w-0 flex-col gap-0.5">
                <span className="text-xs font-medium">{t(option)}</span>
                <span className="text-[11px] text-muted-foreground">
                  {option === "auto" ? autoDesc : t(`${option}Desc`)}
                </span>
              </div>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        {roleLane !== "providers" ? (
          <p
            className="px-2 pt-1 text-[11px] text-muted-foreground"
            data-testid="fusion-mode-engine-note"
          >
            {t(roleLane === "codex" ? "engineNoteCodex" : "engineNoteClaudeCode")}
          </p>
        ) : null}
        {collabCap.advisorAvailable || collabCap.planExecuteAvailable ? (
          <p className="px-2 pt-1 text-[11px] text-muted-foreground">{t("collabStreamingNote")}</p>
        ) : null}
        <p className="px-2 py-1 text-[11px] text-muted-foreground">{t("buffered")}</p>
        {tripped ? (
          <p className="px-2 pb-1 text-[11px] text-warning" data-testid="fusion-mode-paused">
            {t("paused")}
          </p>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
