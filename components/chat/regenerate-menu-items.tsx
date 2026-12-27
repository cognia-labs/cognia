"use client"

import type { RefObject } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import { RefreshCcwIcon, Repeat2Icon } from "lucide-react"
import { useTranslations } from "next-intl"

import { ModelSelectPanel } from "@/components/shared/model-select-panel"
import { ResponsivePicker } from "@/components/shared/responsive-picker"
import { DropdownMenuItem } from "@/components/ui/dropdown-menu"
import { useLaneRuntimeRef } from "@/hooks/agent/use-lane-runtime-ref"
import type { RegenerateOptions } from "@/hooks/chat/agent-chat-edit-regenerate"
import { usePersonAgents } from "@/hooks/chat/use-person-agents"
import { usePersonModelGroups } from "@/hooks/chat/use-person-model-groups"
import { resolveModelDisplayName } from "@/lib/ai/model-options"
import { readTurnRoute } from "@/lib/chat/turn-route/types"
import { getSession } from "@/lib/db/sessions"
import { useChatStore } from "@/stores/chat"
import { useProviderModelSources } from "@/hooks/ai/use-model-settings"
import { useModelPickerPreferencesStore } from "@/stores/shared/model-picker-preferences-store"

type ModelOverride = NonNullable<RegenerateOptions["modelOverride"]>

export interface RegenerateMenuItemsProps {
  sessionId: string | undefined
  /** The provider model that wrote this reply, when one did. */
  repliedBy: ModelOverride | undefined
  disabled?: boolean
  onRegenerate: (options?: RegenerateOptions) => void | Promise<void>
  /** The menu closes: open a {@link RegenerateModelPicker} once it has. */
  onPickModel: () => void
}

/**
 * The message menu's regenerate rows: again as the conversation is set now,
 * on the model that wrote this reply, or on a model picked for this one turn.
 */
export function RegenerateMenuItems({
  sessionId,
  repliedBy,
  disabled,
  onRegenerate,
  onPickModel,
}: RegenerateMenuItemsProps) {
  const t = useTranslations("chat.message")
  const { providerSettings, customProviders } = useProviderModelSources()
  const lane = useLaneRuntimeRef(sessionId)
  // A turn addressed with `@codex` goes back to Codex, whatever the
  // conversation is on (`runRegenerate`).
  const routed = useChatStore((s) => {
    const messages = sessionId ? s.sessions[sessionId]?.messages : undefined
    return Boolean(readTurnRoute(messages?.findLast((row) => row.role === "user")?.metadata))
  })
  // An external agent runs its own model and would ignore a provider's.
  const takesModel = lane.kind === "builtin" && !routed

  return (
    <>
      <DropdownMenuItem disabled={disabled} onSelect={() => void onRegenerate()}>
        <RefreshCcwIcon className="size-4" />
        {t("regenerateLabel")}
      </DropdownMenuItem>
      {takesModel && repliedBy ? (
        <DropdownMenuItem
          disabled={disabled}
          onSelect={() => void onRegenerate({ modelOverride: repliedBy })}
        >
          <Repeat2Icon className="size-4" />
          {t("regenerateWithOriginalModel", {
            model: resolveModelDisplayName(
              repliedBy.providerId ?? "",
              repliedBy.modelId,
              providerSettings,
              customProviders
            ),
          })}
        </DropdownMenuItem>
      ) : null}
      {takesModel ? (
        <DropdownMenuItem disabled={disabled} onSelect={onPickModel}>
          <RefreshCcwIcon className="size-4" />
          {t("regenerateWithModel")}
        </DropdownMenuItem>
      ) : null}
    </>
  )
}

export interface RegenerateModelPickerProps extends Pick<
  RegenerateMenuItemsProps,
  "sessionId" | "repliedBy" | "onRegenerate"
> {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** The button whose menu offered it. */
  anchorRef: RefObject<HTMLElement | null>
}

/**
 * Picks the model for one turn. Its own popover beside the menu's button, and a
 * drawer on a phone: inside the menu, a pointer move takes the focus back and
 * the letters typed into the search run the menu's other rows.
 */
export function RegenerateModelPicker({
  open,
  onOpenChange,
  anchorRef,
  onRegenerate,
  ...panel
}: RegenerateModelPickerProps) {
  const t = useTranslations("chat.message")
  return (
    <ResponsivePicker
      open={open}
      onOpenChange={onOpenChange}
      anchorRef={anchorRef}
      title={t("regenerateWithModel")}
      align="start"
      variant="panel"
      commandClassName="overflow-hidden p-0"
      testId="regenerate-model-picker"
    >
      <OneTurnModelPanel
        {...panel}
        onPick={(modelOverride) => {
          onOpenChange(false)
          void onRegenerate({ modelOverride })
        }}
      />
    </ResponsivePicker>
  )
}

function OneTurnModelPanel({
  sessionId,
  repliedBy,
  onPick,
}: Pick<RegenerateMenuItemsProps, "sessionId" | "repliedBy"> & {
  onPick: (choice: ModelOverride) => void
}) {
  const t = useTranslations("chat.composer.modelPicker")
  const session = useLiveQuery(() => (sessionId ? getSession(sessionId) : undefined), [sessionId])
  const memberGroups = usePersonModelGroups(usePersonAgents().agents, session)
  const recordRecent = useModelPickerPreferencesStore((s) => s.recordRecent)
  return (
    <ModelSelectPanel
      model={repliedBy?.modelId ?? ""}
      provider={repliedBy?.providerId ?? ""}
      leadingGroups={memberGroups ?? undefined}
      hideProviderGroups={memberGroups !== null}
      leadingNotice={memberGroups?.length === 0 ? t("memberNoModels") : null}
      onPickModel={({ providerId }, { id }) => {
        if (!memberGroups) recordRecent(providerId, id)
        onPick({ providerId, modelId: id })
      }}
    />
  )
}
