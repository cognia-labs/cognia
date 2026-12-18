"use client"

// Preset editor: Capability section. System-prompt body + model /
// permission-mode / effort overrides. Pure presentation — state lives in
// the parent `PresetEditor` and propagates via `onPatch`.

import { useTranslations } from "next-intl"

import type { ReactNode } from "react"

import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Textarea } from "@/components/ui/textarea"
import { SettingsCard } from "@/components/settings/common/settings-section"
import { modelPresetOptions } from "@/lib/ai/providers/anthropic-model-options"
import { PERMISSION_MODE_VALUES } from "@/lib/ai/agent/execution/permissions/mode-options"
import type { AppSettings, SendOptions } from "@cognia/agent-config-types"

import { EFFORT_LEVELS } from "./constants"
import type { PresetEditorState } from "../preset-editor-state"

export interface CapabilitySectionProps {
  state: PresetEditorState
  onPatch: (patch: Partial<PresetEditorState>) => void
  defaultOpen?: boolean
  /**
   * Replaces the preset model picker. The member variant edits a provider and
   * model as one pair, with inheritance its host knows and this section does
   * not, so the host renders that field.
   */
  modelField?: ReactNode
  /**
   * Label of the empty option of the permission and effort selects. A preset
   * falls back to the app default; a member inherits from its Squad chain.
   */
  unsetLabel?: string
  /** Hide the permission cap, for a subject that runs no tools (a Squad lead). */
  hidePermissionMode?: boolean
  /** One line under the permission and effort selects explaining where they apply. */
  parameterHint?: ReactNode
}

export function CapabilitySection({
  state,
  onPatch,
  defaultOpen = true,
  modelField,
  unsetLabel,
  hidePermissionMode = false,
  parameterHint,
}: CapabilitySectionProps) {
  const t = useTranslations("presets")
  const tGeneral = useTranslations("settings.general")
  const tSection = useTranslations("presets.editor.sections.capability")

  const safeT = (k: string, fallback: string) => {
    const out = t(k as never)
    return out === `presets.${k}` || out === k ? fallback : out
  }
  const unset = unsetLabel ?? safeT("editor.useAppDefault", "Use app default")

  return (
    <SettingsCard
      title={tSection("title")}
      description={tSection("description")}
      collapsible
      defaultOpen={defaultOpen}
    >
      <div className="space-y-1">
        <Label className="text-xs">{safeT("editor.systemPrompt", "System prompt")}</Label>
        <Textarea
          rows={8}
          value={state.content}
          onChange={(e) => onPatch({ content: e.target.value })}
          className="font-mono text-xs"
          placeholder={safeT("editor.systemPromptPlaceholder", "You are…")}
        />
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        {modelField ?? (
          <div className="space-y-1">
            <Label className="text-xs">{safeT("editor.model", "Model")}</Label>
            <Select
              value={state.model || "__default__"}
              onValueChange={(v) => onPatch({ model: v === "__default__" ? "" : v })}
            >
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="__default__">
                  {safeT("editor.useAppDefault", "Use app default")}
                </SelectItem>
                {modelPresetOptions().map((option) => (
                  <SelectItem key={option.id} value={option.id}>
                    {option.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Input
              value={state.model}
              onChange={(e) => onPatch({ model: e.target.value })}
              placeholder={safeT("editor.customModelPlaceholder", "Or paste a model id")}
              className="font-mono text-xs"
            />
          </div>
        )}
        {!hidePermissionMode && (
          <div className="space-y-1">
            <Label className="text-xs">{safeT("editor.permissionMode", "Permission mode")}</Label>
            <Select
              value={state.permissionMode ?? "__default__"}
              onValueChange={(v) =>
                onPatch({
                  permissionMode:
                    v === "__default__" ? undefined : (v as AppSettings["permissionMode"]),
                })
              }
            >
              <SelectTrigger
                aria-label={safeT("editor.permissionMode", "Permission mode")}
                data-testid="preset-permission-mode"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="__default__">{unset}</SelectItem>
                {PERMISSION_MODE_VALUES.map((m) => (
                  <SelectItem key={m} value={m}>
                    {tGeneral(`permission.${m}` as `permission.${typeof m}`)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        )}
        <div className="space-y-1">
          <Label className="text-xs">{safeT("editor.effort", "Effort")}</Label>
          <Select
            value={state.effort ?? "__default__"}
            onValueChange={(v) =>
              onPatch({
                effort: v === "__default__" ? undefined : (v as SendOptions["effort"]),
              })
            }
          >
            <SelectTrigger
              aria-label={safeT("editor.effort", "Effort")}
              data-testid="preset-effort"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="__default__">{unset}</SelectItem>
              {EFFORT_LEVELS.map((m) => (
                <SelectItem key={m} value={m}>
                  {tGeneral(`effort.${m}` as `effort.${typeof m}`)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>
      {parameterHint ? (
        <p className="text-xs text-muted-foreground" data-testid="capability-parameter-hint">
          {parameterHint}
        </p>
      ) : null}
    </SettingsCard>
  )
}
