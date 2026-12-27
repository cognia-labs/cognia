"use client"

/**
 * "Set as default" for the welcome composer (ADR-0270 §7).
 *
 * The welcome's engine, model, effort, permission, mode and per-agent model
 * picks belong to the conversation the first send starts, never to the app's
 * defaults. This control is the one place the welcome writes a default: it
 * appears only once a pick differs from the default it would otherwise start
 * on, lists each such pick, and offers "Set as default" for each one (and for
 * all of them). A pick made the default is no longer listed.
 *
 * One control rather than an action inside each picker: the permission chip
 * is a cycle button with no menu to hold it, and the row says out loud that
 * these choices are this conversation's alone.
 *
 * The writes are the ones the controls made before the draft existed:
 * `chooseNewThreadRuntimeRef` for the lane, `setDefaultComposition` for the
 * mode, and the app settings for model, Auto, effort, permission and per-agent
 * models.
 */

import { useMemo, useState } from "react"
import { useTranslations } from "next-intl"
import { PinIcon } from "lucide-react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { cn } from "@/lib/utils"
import { useAgentRuntimeCatalog } from "@/hooks/agent/use-agent-runtime-catalog"
import { useNewThreadDefaultRuntimeRef } from "@/hooks/agent/use-lane-runtime-ref"
import { usePresetCatalog } from "@/hooks/agent/use-preset-catalog"
import { chooseNewThreadRuntimeRef } from "@/lib/agent/session-runtime-choice"
import { presetDisplayName } from "@/lib/agent/composition/preset-label"
import { findRuntimeByKey, runtimeRefKey } from "@/lib/ai/agent/runtime-catalog/types"
import { resolveModelDisplayName } from "@/lib/ai/model-options"
import { DEFAULT_AUTO_ROUTING } from "@cognia/plugin-contract/types/routing/tool-route"
import { sameDraftValue } from "@/lib/chat/new-chat-draft"
import { permissionModeMeta } from "@/lib/settings/permission-mode-meta"
import { useAgentRuntimeStore } from "@/stores/agent/agent-runtime-store"
import { useExternalAgentStore } from "@/stores/agent/external-agent-store"
import { useChatStore } from "@/stores/chat"
import { useNewChatDraftStore } from "@/stores/chat/new-chat-draft-store"
import { useProjectStore } from "@/stores/project/project-store"
import { useSettingsStore } from "@/stores/settings"
import type { ExternalAgentModelChoice } from "@cognia/agent-config-types"

interface WelcomeDefaultsItem {
  id: string
  label: string
  value: string
  setDefault: () => Promise<void> | void
}

export function WelcomeDefaultsControl({ className }: { className?: string }) {
  const t = useTranslations("chat.composer.welcomeDefaults")
  const tFields = useTranslations("chat.composer.toolbar.moreMenu")
  const tEffort = useTranslations("chat.composer.effort")
  const tPermission = useTranslations("chat.permissionMode")
  const tPicker = useTranslations("chat.composer.modelPicker")
  const tRuntime = useTranslations("agentRuntime")
  const tModes = useTranslations("agentMode.modes")
  const [open, setOpen] = useState(false)

  const draft = useNewChatDraftStore((s) => s.draft)
  const setNewChatDraft = useNewChatDraftStore((s) => s.setNewChatDraft)
  // The permission draft is the chat store's no-session projection.
  const permissionDraft = useChatStore((s) => (s.activeSessionId == null ? s.permissionMode : null))
  const settings = useSettingsStore((s) => s.settings)
  const saveSettings = useSettingsStore((s) => s.save)
  const defaultLane = useNewThreadDefaultRuntimeRef()
  const defaultComposition = useAgentRuntimeStore((s) => s.defaultComposition)
  const setDefaultComposition = useAgentRuntimeStore((s) => s.setDefaultComposition)
  const activeProjectId = useProjectStore((s) => s.activeProjectId)
  const agents = useExternalAgentStore((s) => s.agents)
  const { runtimes } = useAgentRuntimeCatalog()
  const presets = usePresetCatalog()

  const items = useMemo<WelcomeDefaultsItem[]>(() => {
    const out: WelcomeDefaultsItem[] = []
    const modelName = (provider: string | undefined, model: string) =>
      resolveModelDisplayName(
        provider,
        model,
        settings?.providerSettings,
        settings?.customProviders
      )

    if (draft.runtimeRef && runtimeRefKey(draft.runtimeRef) !== runtimeRefKey(defaultLane)) {
      const ref = draft.runtimeRef
      const row = findRuntimeByKey(runtimes, runtimeRefKey(ref))
      out.push({
        id: "runtime",
        label: tFields("runtime"),
        value: row?.nameKey ? tRuntime(row.nameKey) : (row?.name ?? runtimeRefKey(ref)),
        setDefault: () => {
          chooseNewThreadRuntimeRef(ref, activeProjectId)
          setNewChatDraft({ runtimeRef: undefined })
        },
      })
    }

    const defaultsToAuto = Boolean(
      settings?.autoRouting?.enabled && settings.autoRouting.defaultSelection === "auto"
    )
    const isDefaultModel =
      draft.model === "auto"
        ? defaultsToAuto
        : !defaultsToAuto &&
          draft.model === settings?.defaultModel &&
          draft.providerOverride === settings?.defaultProvider
    if (draft.model !== undefined && !isDefaultModel) {
      const model = draft.model
      const provider = draft.providerOverride
      out.push({
        id: "model",
        label: tFields("model"),
        value: model === "auto" ? tPicker("autoModel") : modelName(provider, model),
        // The draft stays: the workspace's agent may name a model of its own,
        // which outranks the app default this just became.
        setDefault: () =>
          saveSettings(({ autoRouting }) =>
            model === "auto"
              ? {
                  autoRouting: {
                    ...(autoRouting ?? DEFAULT_AUTO_ROUTING),
                    enabled: true,
                    defaultSelection: "auto",
                  },
                }
              : {
                  defaultModel: model,
                  defaultProvider: provider,
                  ...(autoRouting?.defaultSelection === "auto"
                    ? { autoRouting: { ...autoRouting, defaultSelection: "manual" } }
                    : {}),
                }
          ),
      })
    }

    const agentDefaults = settings?.externalAgentModelDefaults
    for (const [agentId, choice] of Object.entries(draft.externalAgentModels ?? {})) {
      if (!choice || sameDraftValue(choice, agentDefaults?.[agentId])) continue
      const agent = agents[agentId]?.name ?? agentId
      out.push({
        id: `agent:${agentId}`,
        label: t("agentModel", { agent }),
        value: agentChoiceLabel(choice, agent),
        setDefault: async () => {
          await saveSettings({
            externalAgentModelDefaults: {
              ...useSettingsStore.getState().settings?.externalAgentModelDefaults,
              [agentId]: choice,
            },
          })
          const picks = { ...useNewChatDraftStore.getState().draft.externalAgentModels }
          delete picks[agentId]
          setNewChatDraft({
            externalAgentModels: Object.keys(picks).length > 0 ? picks : undefined,
          })
        },
      })
    }

    const defaultLevel = settings?.defaultThinkingLevel ?? "off"
    if (draft.thinkingLevel !== undefined && draft.thinkingLevel !== defaultLevel) {
      const level = draft.thinkingLevel
      out.push({
        id: "effort",
        label: tEffort("title"),
        value: tEffort(`level.${level}` as "level.off"),
        setDefault: async () => {
          await saveSettings({ defaultThinkingLevel: level })
          setNewChatDraft({ thinkingLevel: undefined })
        },
      })
    }

    if (permissionDraft && permissionDraft !== (settings?.permissionMode ?? "default")) {
      const mode = permissionDraft
      out.push({
        id: "permission",
        label: tFields("permission"),
        value: tPermission(`${permissionModeMeta(mode).i18nKey}.label` as "default.label"),
        // The draft stays: it now equals the default, so it is no longer listed.
        setDefault: () => saveSettings({ permissionMode: mode }),
      })
    }

    if (draft.composition && !sameDraftValue(draft.composition, defaultComposition)) {
      const selection = draft.composition
      const preset = presets.find((entry) => entry.id === selection.presetId)
      out.push({
        id: "mode",
        label: tFields("mode"),
        value: preset ? presetDisplayName(preset, tModes) : selection.presetId,
        setDefault: () => {
          setDefaultComposition(selection)
          setNewChatDraft({ composition: undefined })
        },
      })
    }
    return out

    function agentChoiceLabel(choice: ExternalAgentModelChoice, agent: string): string {
      if (choice.kind === "cognia")
        return modelName(choice.binding.providerId, choice.binding.modelId)
      return choice.modelId ?? tPicker("agentDefaultModel", { agent })
    }
  }, [
    draft,
    permissionDraft,
    settings,
    defaultLane,
    defaultComposition,
    runtimes,
    presets,
    agents,
    activeProjectId,
    saveSettings,
    setNewChatDraft,
    setDefaultComposition,
    t,
    tFields,
    tEffort,
    tPermission,
    tPicker,
    tRuntime,
    tModes,
  ])

  if (items.length === 0) return null

  const run = async (targets: readonly WelcomeDefaultsItem[]) => {
    try {
      for (const item of targets) await item.setDefault()
    } catch (error) {
      toast.error(t("failed"), {
        description: error instanceof Error ? error.message : String(error),
      })
    }
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-label={t("aria", { count: items.length })}
          data-testid="welcome-defaults"
          data-count={items.length}
          className={cn("h-7 shrink-0 gap-1 px-2 text-[11px] font-normal", className)}
        >
          <PinIcon aria-hidden className="size-3.5" />
          <span>{t("chip")}</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        side="top"
        className="w-72 p-3"
        data-testid="welcome-defaults-panel"
      >
        <p className="text-xs font-medium">{t("title")}</p>
        <p className="mt-0.5 text-[11px] leading-relaxed text-muted-foreground">
          {t("description")}
        </p>
        <ul className="mt-2 flex flex-col gap-1">
          {items.map((item) => (
            <li
              key={item.id}
              className="flex min-w-0 items-center gap-2 rounded-md px-1.5 py-1 text-xs hover:bg-muted/60"
              data-testid={`welcome-defaults-row-${item.id}`}
            >
              <span className="shrink-0 text-muted-foreground">{item.label}</span>
              <span className="min-w-0 flex-1 truncate font-medium" title={item.value}>
                {item.value}
              </span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-6 shrink-0 px-2 text-[11px]"
                onClick={() => void run([item])}
                data-testid={`welcome-defaults-set-${item.id}`}
              >
                {t("setOne")}
              </Button>
            </li>
          ))}
        </ul>
        {items.length > 1 ? (
          <Button
            type="button"
            size="sm"
            className="mt-2 h-7 w-full text-xs"
            onClick={() => void run(items)}
            data-testid="welcome-defaults-set-all"
          >
            {t("setAll")}
          </Button>
        ) : null}
      </PopoverContent>
    </Popover>
  )
}
