"use client"

// Preset editor: Tools section. Allowed/disallowed tool whitelists + skill
// stack (ordered) + MCP server subset. Owns the local text state for the
// comma-separated tool inputs and parses to arrays on every change so the
// parent `PresetEditor` always reads canonical `string[]` arrays from
// `state.allowedTools` / `state.disallowedTools` at submit time.

import { useState } from "react"
import { useTranslations } from "next-intl"

import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { ItemMultiSelect } from "@/components/shared/item-multi-select"
import { SettingsCard } from "@/components/settings/common/settings-section"
import type { McpServer, Skill } from "@cognia/agent-config-types"

import type { PresetEditorState } from "../preset-editor-state"

export interface ToolsSectionProps {
  state: PresetEditorState
  onPatch: (patch: Partial<PresetEditorState>) => void
  skillsCatalog: Skill[]
  mcpCatalog: McpServer[]
  defaultOpen?: boolean
}

export function ToolsSection({
  state,
  onPatch,
  skillsCatalog,
  mcpCatalog,
  defaultOpen = true,
}: ToolsSectionProps) {
  const t = useTranslations("presets")
  const tSection = useTranslations("presets.editor.sections.tools")

  const safeT = (k: string, fallback: string) => {
    const out = t(k as never)
    return out === `presets.${k}` || out === k ? fallback : out
  }

  // Local text state hydrates from parent state.allowedTools once per
  // parent-driven reset. The parent signals a reset by replacing the
  // `state.allowedTools` array reference on `initial` change; we mirror the
  // previous reference in state and re-hydrate the text only on that
  // transition, not on every onPatch round-trip. Derived during render per
  // React 19 guidance — calling setState in an effect for prop-mirroring
  // trips react-hooks/set-state-in-effect.
  const [allowText, setAllowText] = useState(() => state.allowedTools.join(", "))
  const [denyText, setDenyText] = useState(() => state.disallowedTools.join(", "))
  const [lastAllowedSource, setLastAllowedSource] = useState(state.allowedTools)
  const [lastDisallowedSource, setLastDisallowedSource] = useState(state.disallowedTools)

  if (lastAllowedSource !== state.allowedTools) {
    const parsed = parseChips(allowText)
    const same =
      parsed.length === state.allowedTools.length &&
      parsed.every((v, i) => v === state.allowedTools[i])
    setLastAllowedSource(state.allowedTools)
    if (!same) setAllowText(state.allowedTools.join(", "))
  }
  if (lastDisallowedSource !== state.disallowedTools) {
    const parsed = parseChips(denyText)
    const same =
      parsed.length === state.disallowedTools.length &&
      parsed.every((v, i) => v === state.disallowedTools[i])
    setLastDisallowedSource(state.disallowedTools)
    if (!same) setDenyText(state.disallowedTools.join(", "))
  }

  const handleAllowChange = (next: string) => {
    setAllowText(next)
    onPatch({ allowedTools: parseChips(next) })
  }
  const handleDenyChange = (next: string) => {
    setDenyText(next)
    onPatch({ disallowedTools: parseChips(next) })
  }

  return (
    <SettingsCard
      title={tSection("title")}
      description={tSection("description")}
      collapsible
      defaultOpen={defaultOpen}
    >
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="space-y-1">
          <Label className="text-xs">
            {safeT("editor.allowedTools", "Allowed tools (comma-separated)")}
          </Label>
          <Input
            value={allowText}
            onChange={(e) => handleAllowChange(e.target.value)}
            // i18n-exempt: literal tool identifiers, must match real tool names
            placeholder="Bash, Read, WebSearch"
            className="font-mono text-xs"
          />
        </div>
        <div className="space-y-1">
          <Label className="text-xs">
            {safeT("editor.disallowedTools", "Disallowed tools (comma-separated)")}
          </Label>
          <Input
            value={denyText}
            onChange={(e) => handleDenyChange(e.target.value)}
            // i18n-exempt: literal tool identifier, must match a real tool name
            placeholder="Bash"
            className="font-mono text-xs"
          />
        </div>
      </div>

      <ItemMultiSelect
        label={safeT("editor.skills", "Skills")}
        helpText={safeT(
          "editor.skillsHelp",
          "Order matters — earlier skills are appended first to the system prompt."
        )}
        items={skillsCatalog.map((sk) => ({
          id: sk.id,
          name: sk.name,
          description: sk.description,
        }))}
        selectedIds={state.skillIds}
        onChange={(ids) => onPatch({ skillIds: ids })}
        emptyHint={safeT("editor.skillsEmptyHint", "(no skills selected)")}
      />

      <ItemMultiSelect
        label={safeT("editor.mcpServers", "MCP servers")}
        helpText={safeT(
          "editor.mcpServersHelp",
          'Leave all unselected to mean "use every enabled server".'
        )}
        items={mcpCatalog.map((m) => ({
          id: m.id,
          name: m.name,
          description: `${m.transport}${m.enabled ? "" : " — disabled"}`,
        }))}
        selectedIds={state.mcpServerIds ?? []}
        allowEmpty
        emptyHint={safeT("editor.mcpServersEmptyHint", "(uses all enabled MCP servers)")}
        onChange={(ids) => onPatch({ mcpServerIds: ids.length > 0 ? ids : undefined })}
      />
    </SettingsCard>
  )
}

function parseChips(text: string): string[] {
  return text
    .split(/[,\n]/)
    .map((s) => s.trim())
    .filter(Boolean)
}
