"use client"

/**
 * Teammate config editor dialog.
 *
 * Hosts `<PresetEditor>` in its member variant for the shared Identity /
 * Capability / Tools sections, then injects the agent-team sections via
 * `extraSections`.
 *
 * Every field is one draft: nothing is written while the dialog is open.
 * Cancel discards the draft; Save writes only the fields this session
 * changed onto the LIVE teammate row (`diffTeammateConfig` +
 * `applyTeammateConfigPatch`), so a value something else wrote meanwhile
 * survives unless this session changed that same field.
 *
 * Source-of-truth split (per [[feedback_reuse_existing_components]]):
 *   - Shared fields flow through `<PresetEditor>`; `teammateToPresetState` +
 *     `presetStateToTeammateConfig` are the only domain glue.
 *   - Roster fields the preset editor does not cover (engine, Fusion action,
 *     specialization, twin, execution binding, temperature, sandbox) render
 *     inside `extraSections` and edit the same draft.
 *   - The provider/model pair is the Squad's own field (`TeammateModelField`),
 *     shown for the lead as well: the lead runs on its own pair, else the app
 *     default, never the Squad default.
 */

import { useMemo, useState, type Dispatch, type SetStateAction } from "react"
import { useTranslations } from "next-intl"
import { useLiveQuery } from "dexie-react-hooks"

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { SettingsCard } from "@/components/settings/common/settings-section"
import { SandboxPolicyFields } from "@/components/settings/sandbox/sandbox-policy-card"
import { PresetEditor, type PresetEditorOnPatch } from "@/components/settings/presets/preset-editor"
import type { PresetEditorState } from "@/components/settings/presets/preset-editor-state"
import { NativeToolsSection } from "@/components/settings/presets/editor-sections/native-tools-section"
import { CharacterSection } from "@/components/settings/presets/editor-sections/character-section"
import { SubagentSection } from "@/components/settings/presets/editor-sections/subagent-section"
import { ExternalPresetSection } from "@/components/settings/presets/editor-sections/external-preset-section"
import { TeamCapabilityOverlaySection } from "@/components/settings/presets/editor-sections/team-capability-overlay-section"
import { listSkills } from "@/lib/db/skills"
import { listMcpServers } from "@/lib/db/mcp-servers"
import { listTwins } from "@/lib/db/twins"
import { resolveCharacterById } from "@/lib/db/characters"
import {
  migrateTeammateExecutionBinding,
  resolveTeammateExecutionBinding,
} from "@/lib/squads/teammate/execution-binding-resolver"
import {
  applyTeammateConfigPatch,
  diffTeammateConfig,
  presetStateToTeammateConfig,
  teammateToPresetState,
} from "@/lib/squads/teammate/teammate-preset-adapter"
import {
  resolveTeammateModelSelection,
  teammateModelCatalog,
  teammateParameterSupport,
  type TeammateModelSelection,
} from "@/lib/squads/teammate/teammate-model-selection"
import type {
  AgentTeam,
  AgentTeammate,
  TeammateConfig,
  TeammateRuntime,
} from "@cognia/plugin-contract/types/agent/agent-team"
import { clampSandboxPolicy } from "@/lib/sandbox/policy-bridge"
import { resolveAppDefaultModel } from "@/lib/ai/app-default-model"
import { useAgentTeamStore } from "@/stores/squads/agent-team-store/store"
import { useSquadAppSettings } from "./use-squad-app-settings"
import { TeammateExecutionBindingField } from "@/components/agent/team/teammate-execution-binding-field"
import {
  RUNTIME_OPTIONS,
  runtimeLabelKey,
  withTeammateConfigPin,
  withTeammateRuntime,
} from "./runtime-options"
import { ExternalAgentConfigPinField } from "@/components/agent/external-agent/external-agent-config-pin-field"
import { FusionActionField } from "@/components/router-fusion/fusion-action-field"
import { CogniaModelPicker } from "@/components/agent/external-agent/cognia-model-picker"
import { getPresetConfig } from "@/lib/ai/agent/external/config/presets"
import type { ExternalAgentCogniaModelBinding } from "@cognia/plugin-contract/types/agent/external-agent"
import { formatModelPair, TeammateModelField, useProviderLabel } from "./teammate-model-field"
import { TeammateTemperatureField } from "./teammate-temperature-field"

export interface TeammateConfigDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  teammate: AgentTeammate
  team: AgentTeam
}

/** Sentinel for the "no twin" Select option (Radix reserves the empty string). */
const TWIN_NONE_VALUE = "__none__"

/** Keep an incomplete picker draft out of the member's draft config. */
function TeammateGatewayField({
  presetId,
  value,
  onChange,
}: {
  presetId?: string
  value?: ExternalAgentCogniaModelBinding | null
  onChange: (binding: ExternalAgentCogniaModelBinding | null) => void
}) {
  const [draft, setDraft] = useState(value ?? null)
  const preset = presetId ? getPresetConfig(presetId) : undefined
  if (!preset && !draft) return null
  return (
    <CogniaModelPicker
      config={
        preset
          ? { ...preset, metadata: { ...preset.metadata, preset: presetId } }
          : { protocol: "acp", transport: "stdio" }
      }
      value={draft}
      onChange={(binding) => {
        setDraft(binding)
        if (!binding || (binding.providerId && binding.modelId)) onChange(binding)
      }}
    />
  )
}

export function TeammateConfigDialog({
  open,
  onOpenChange,
  teammate,
  team,
}: TeammateConfigDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-3xl">
        {/* Mounted per opening and per teammate, so switching members resets the draft. */}
        {open ? (
          <TeammateConfigEditor
            key={teammate.id}
            teammate={teammate}
            team={team}
            onClose={() => onOpenChange(false)}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  )
}

function TeammateConfigEditor({
  teammate: teammateProp,
  team,
  onClose,
}: {
  teammate: AgentTeammate
  team: AgentTeam
  onClose: () => void
}) {
  const t = useTranslations("agentTeamsWorkspace.teammateConfig")
  const tRuntime = useTranslations("agentTeamsWorkspace.chat.runtime")

  // What the dialog opened with: the baseline the save diff compares against.
  // Frozen at mount so a parent re-render cannot move it (or reseed the editor).
  const [opened] = useState(teammateProp)
  const isLead = opened.role === "lead"
  const [draft, setDraft] = useState<TeammateConfig>(() => opened.config)
  const patchDraft = (patch: Partial<TeammateConfig>) => setDraft((prev) => ({ ...prev, ...patch }))
  // Save merges onto whatever the row holds at that moment.
  const liveTeammate = useAgentTeamStore((s) => s.teammates?.[opened.id])
  const updateTeammate = useAgentTeamStore((s) => s.updateTeammate)

  const settings = useSquadAppSettings()
  const catalog = useMemo(() => teammateModelCatalog(settings), [settings])
  // A member bound to a remote worker runs on the worker's own settings: the
  // handoff carries no temperature or effort, so the editor says so.
  const memberRemote =
    !isLead &&
    resolveTeammateExecutionBinding({
      member: draft.execution ?? migrateTeammateExecutionBinding(draft),
      teamDefault: team.config.defaultExecution,
    }).executionTarget.mode !== "colocate"
  const providerLabel = useProviderLabel()
  const appDefault = useMemo(() => resolveAppDefaultModel(settings), [settings])

  const skillsRaw = useLiveQuery(() => listSkills(), [])
  const mcpRaw = useLiveQuery(() => listMcpServers(), [])
  const twinsRaw = useLiveQuery(() => listTwins({ includeArchived: false }), [])
  const skills = useMemo(() => skillsRaw ?? [], [skillsRaw])
  const mcpServers = useMemo(() => mcpRaw ?? [], [mcpRaw])
  const twins = useMemo(() => twinsRaw ?? [], [twinsRaw])

  const inheritedSandboxPolicy = team.config.sandboxPolicy
  const effectiveSandboxPolicy =
    clampSandboxPolicy(inheritedSandboxPolicy, draft.sandboxPolicy) ?? {}
  const sandboxEnabled = draft.sandboxEnabled ?? team.config.sandboxEnabled ?? false

  // Freeze the editor seed at mount alongside `opened` so live `team` ticks
  // (progress, status, token usage) cannot reset unsaved `PresetEditor` edits.
  const [initial] = useState(() => teammateToPresetState(opened, team))

  const pairText = (provider?: string, model?: string) =>
    formatModelPair({ provider, model }, providerLabel, t("modelField.unset"))

  return (
    <>
      <DialogHeader>
        <DialogTitle>{t("title", { name: opened.name })}</DialogTitle>
        <DialogDescription>{t("description")}</DialogDescription>
      </DialogHeader>
      <div className="max-h-[70vh] overflow-y-auto pr-1">
        <PresetEditor
          variant="member"
          initial={initial}
          skillsCatalog={skills}
          mcpCatalog={mcpServers}
          submitLabel={t("save")}
          requireContent={false}
          unsetLabel={t("inherit")}
          hidePermissionMode={isLead}
          parameterHint={({ state }) =>
            isLead
              ? t("parameterHint.lead")
              : resolveMemberExternalPresetId(draft, state)
                ? t("parameterHint.external")
                : memberRemote
                  ? t("parameterHint.remote")
                  : t("parameterHint.builtIn")
          }
          modelField={({ state, onPatch }) => (
            <MemberModelField
              state={state}
              onPatch={onPatch}
              draft={draft}
              team={team}
              role={opened.role}
              pairText={pairText}
              appDefaultText={pairText(appDefault.provider, appDefault.model)}
              catalog={catalog}
              externalLabel={(presetId) =>
                draft.runtime && draft.runtime !== "claude"
                  ? tRuntime(runtimeLabelKey(draft.runtime))
                  : (getPresetConfig(presetId)?.name ?? presetId)
              }
            />
          )}
          onCancel={onClose}
          onSave={async (output) => {
            const state: PresetEditorState = {
              ...initial,
              name: output.name,
              description: output.description ?? "",
              content: output.content,
              model: output.model ?? "",
              providerId: output.providerId ?? "",
              permissionMode: isLead ? initial.permissionMode : output.permissionMode,
              effort: output.effort,
              allowedTools: output.allowedTools ?? [],
              disallowedTools: output.disallowedTools ?? [],
              mcpServerIds: output.mcpServerIds,
              skillIds: output.skillIds ?? [],
              nativeAnthropicToolIds: output.nativeAnthropicToolIds,
              characterPackId: output.characterPackId,
              externalAgentPresetId: output.externalAgentPresetId,
              subagentIds: output.subagentIds,
            }
            const edited = presetStateToTeammateConfig(state, draft, team)
            // A gateway binding belongs to an external runtime; a member saved
            // back onto the built-in engine with no external preset drops it.
            if (
              edited.cogniaModel &&
              (edited.runtime ?? "claude") === "claude" &&
              !state.externalAgentPresetId
            ) {
              edited.cogniaModel = null
            }
            const patch = diffTeammateConfig(opened.config, edited)
            const config = applyTeammateConfigPatch(liveTeammate?.config ?? opened.config, patch)
            const description = output.description ?? ""
            updateTeammate(opened.id, {
              ...(output.name !== opened.name ? { name: output.name } : {}),
              ...(description !== (opened.description ?? "") ? { description } : {}),
              config,
            })
            onClose()
          }}
          extraSections={({ state, onPatch }) => (
            <MemberExtraSections
              state={state}
              onPatch={onPatch}
              opened={opened}
              isLead={isLead}
              draft={draft}
              setDraft={setDraft}
              patchDraft={patchDraft}
              team={team}
              catalog={catalog}
              appDefaultProvider={appDefault.provider}
              memberRemote={memberRemote}
              twins={twins}
              inheritedSandboxPolicy={inheritedSandboxPolicy}
              effectiveSandboxPolicy={effectiveSandboxPolicy}
              sandboxEnabled={sandboxEnabled}
            />
          )}
        />
      </div>
    </>
  )
}

function resolveMemberExternalPresetId(
  draft: TeammateConfig,
  state: PresetEditorState
): string | undefined {
  return draft.runtime && draft.runtime !== "claude" ? draft.runtime : state.externalAgentPresetId
}

/**
 * Shared live resolution of the member's backing agent, external preset id,
 * and effective/inherited provider/model pairs so the model field, binding
 * preview, and temperature reach never disagree.
 */
function useMemberModelContext({
  state,
  draft,
  team,
  role,
  catalog,
}: {
  state: PresetEditorState
  draft: TeammateConfig
  team: AgentTeam
  role: AgentTeammate["role"]
  catalog: ReturnType<typeof teammateModelCatalog>
}) {
  const baseAgentId = state.characterPackId
  const baseAgent = useLiveQuery(
    () => (baseAgentId ? resolveCharacterById(baseAgentId) : undefined),
    [baseAgentId]
  )
  const externalPresetId = resolveMemberExternalPresetId(draft, state)
  const lower = { ...draft, provider: undefined, model: undefined }
  const inherited: TeammateModelSelection = resolveTeammateModelSelection({
    teammate: { role, config: lower },
    team,
    ...(baseAgent ? { baseAgent } : {}),
    catalog,
  })
  const provider = state.providerId || undefined
  const model = state.model.trim() || undefined
  const effective: TeammateModelSelection = resolveTeammateModelSelection({
    teammate: {
      role,
      config: { ...lower, provider: provider as TeammateConfig["provider"], model },
    },
    team,
    ...(baseAgent ? { baseAgent } : {}),
    catalog,
  })
  return { baseAgent, externalPresetId, inherited, effective, provider }
}

function MemberExtraSections({
  state,
  onPatch,
  opened,
  isLead,
  draft,
  setDraft,
  patchDraft,
  team,
  catalog,
  appDefaultProvider,
  memberRemote,
  twins,
  inheritedSandboxPolicy,
  effectiveSandboxPolicy,
  sandboxEnabled,
}: {
  state: PresetEditorState
  onPatch: PresetEditorOnPatch
  opened: AgentTeammate
  isLead: boolean
  draft: TeammateConfig
  setDraft: Dispatch<SetStateAction<TeammateConfig>>
  patchDraft: (patch: Partial<TeammateConfig>) => void
  team: AgentTeam
  catalog: ReturnType<typeof teammateModelCatalog>
  appDefaultProvider?: string
  memberRemote: boolean
  twins: Awaited<ReturnType<typeof listTwins>>
  inheritedSandboxPolicy: AgentTeam["config"]["sandboxPolicy"]
  effectiveSandboxPolicy: NonNullable<TeammateConfig["sandboxPolicy"]>
  sandboxEnabled: boolean
}) {
  const t = useTranslations("agentTeamsWorkspace.teammateConfig")
  const tRuntime = useTranslations("agentTeamsWorkspace.chat.runtime")
  const tFusion = useTranslations("routerFusionModes")
  const tSandboxNetwork = useTranslations("settings.sandbox.policy.network")

  const { externalPresetId, effective } = useMemberModelContext({
    state,
    draft,
    team,
    role: opened.role,
    catalog,
  })
  const reach = isLead
    ? "always"
    : teammateParameterSupport({
        ...(draft.runtime ? { runtime: draft.runtime } : {}),
        ...((effective.provider ?? appDefaultProvider)
          ? { provider: effective.provider ?? appDefaultProvider }
          : {}),
        ...(externalPresetId ? { externalPresetId } : {}),
        remote: memberRemote,
      }).temperature

  return (
    <>
      <SettingsCard title={t("rosterSection.title")} description={t("rosterSection.description")}>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <div className="space-y-1">
            <Label className="text-xs">{t("rosterSection.runtime")}</Label>
            <Select
              value={draft.runtime ?? "claude"}
              onValueChange={(v) => {
                setDraft((prev) => ({
                  // A runtime switch drops the exact-config pin,
                  // which names a config of the old runtime.
                  ...withTeammateRuntime(prev, v as TeammateRuntime),
                  ...(v === "claude" && !state.externalAgentPresetId && prev.cogniaModel
                    ? { cogniaModel: null }
                    : {}),
                }))
              }}
            >
              <SelectTrigger className="h-8 text-xs" data-testid="teammate-runtime">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {RUNTIME_OPTIONS.map((r) => (
                  <SelectItem key={r} value={r}>
                    {tRuntime(runtimeLabelKey(r))}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          {/* Router + Fusion action (ADR-0188). Auto — the
              default — keeps the member's ordinary channel; the
              other modes run the member turn as a session-less
              child fusion run of the team run. */}
          <div className="space-y-1">
            <Label className="text-xs" htmlFor="teammate-fusion-action">
              {tFusion("field.label")}
            </Label>
            <FusionActionField
              id="teammate-fusion-action"
              value={draft.fusionAction}
              // The member runs in the TEAM's project; the runtime
              // asks the same project for its checkout before a
              // delegate turn spends anything.
              projectId={team.projectId ?? null}
              delivery={draft.fusionDelegateDelivery}
              onDeliveryChange={(value) => patchDraft({ fusionDelegateDelivery: value })}
              onChange={(value) => patchDraft({ fusionAction: value })}
            />
          </div>
          <div className="space-y-1">
            <Label className="text-xs" htmlFor="teammate-specialization">
              {t("rosterSection.specialization")}
            </Label>
            <Input
              id="teammate-specialization"
              className="h-8 text-xs"
              value={draft.specialization ?? ""}
              onChange={(e) => patchDraft({ specialization: e.target.value })}
              onBlur={(e) => patchDraft({ specialization: e.target.value.trim() || undefined })}
            />
          </div>
        </div>
        {!isLead && draft.runtime && draft.runtime !== "claude" && (
          <ExternalAgentConfigPinField
            presetId={draft.runtime}
            presetLabel={tRuntime(runtimeLabelKey(draft.runtime))}
            value={draft.externalAgentConfigId}
            onChange={(configId) => setDraft((prev) => withTeammateConfigPin(prev, configId))}
            data-testid="teammate-config-pin"
          />
        )}
        {!isLead && (
          <TeammateGatewayField
            key={`${opened.id}:${draft.runtime}:${state.externalAgentPresetId}`}
            presetId={externalPresetId}
            value={draft.cogniaModel}
            onChange={(cogniaModel) => patchDraft({ cogniaModel })}
          />
        )}
        <div className="space-y-1">
          <Label className="text-xs">{t("rosterSection.twin")}</Label>
          <Select
            value={draft.twinId ?? TWIN_NONE_VALUE}
            onValueChange={(v) => patchDraft({ twinId: v === TWIN_NONE_VALUE ? undefined : v })}
          >
            <SelectTrigger className="h-8 text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={TWIN_NONE_VALUE}>{t("rosterSection.twinNone")}</SelectItem>
              {twins.map((tw) => (
                <SelectItem key={tw.id} value={tw.id}>
                  {tw.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <p className="text-[10px] text-muted-foreground">{t("rosterSection.twinHint")}</p>
        </div>
        {/* ADR-0090: inherit | pinned | pool execution binding. */}
        <TeammateExecutionBindingField
          value={draft.execution}
          teamDefault={team.config.defaultExecution}
          onChange={(execution) => patchDraft({ execution })}
          selection={effective}
          catalog={catalog}
        />
        <TeammateTemperatureField
          value={draft.temperature}
          onChange={(temperature) => patchDraft({ temperature })}
          {...(!isLead && typeof team.config.defaultTemperature === "number"
            ? { inherited: team.config.defaultTemperature }
            : {})}
          reach={reach}
        />
      </SettingsCard>
      <SettingsCard title={t("sandboxSection.title")} description={t("sandboxSection.description")}>
        <div className="flex items-center justify-between gap-4">
          <div className="space-y-1">
            <Label htmlFor={`teammate-sandbox-${opened.id}`}>{t("sandboxSection.enabled")}</Label>
            <p className="text-xs text-muted-foreground">{t("sandboxSection.enabledHint")}</p>
          </div>
          <Switch
            id={`teammate-sandbox-${opened.id}`}
            checked={sandboxEnabled}
            onCheckedChange={(next) => patchDraft({ sandboxEnabled: next })}
            aria-label={t("sandboxSection.enabled")}
            data-testid="teammate-sandbox-enabled"
          />
        </div>
        <p className="rounded-md bg-muted px-3 py-2 text-xs text-muted-foreground">
          {inheritedSandboxPolicy
            ? t("sandboxSection.inheritedCeiling", {
                cpu: inheritedSandboxPolicy.maxCpuSeconds ?? 0,
                memory: inheritedSandboxPolicy.maxMemoryMb ?? 0,
                network: tSandboxNetwork(inheritedSandboxPolicy.network ?? "on"),
                roots: inheritedSandboxPolicy.writableRoots?.join(", ") || "—",
              })
            : t("sandboxSection.inheritedNone")}
        </p>
        <SandboxPolicyFields
          policy={effectiveSandboxPolicy}
          testIdPrefix="teammate-sandbox-policy"
          onChange={(candidate) =>
            patchDraft({
              sandboxPolicy: clampSandboxPolicy(inheritedSandboxPolicy, candidate),
            })
          }
        />
      </SettingsCard>
      <NativeToolsSection state={state} onPatch={onPatch} />
      <CharacterSection state={state} onPatch={onPatch} />
      <p className="text-xs text-muted-foreground" data-testid="teammate-character-hint">
        {t("characterHint")}
      </p>
      <SubagentSection state={state} onPatch={onPatch} />
      <ExternalPresetSection state={state} onPatch={onPatch} />
      <TeamCapabilityOverlaySection state={state} teamBundle={team.config.capabilities} />
    </>
  )
}

/**
 * The pair field for the member's own level. Inherits from the backing agent,
 * then the Squad default (members only), then the app default: the same chain
 * dispatch walks, minus the budget downshift that only exists mid-run.
 */
function MemberModelField({
  state,
  onPatch,
  draft,
  team,
  role,
  pairText,
  appDefaultText,
  catalog,
  externalLabel,
}: {
  state: PresetEditorState
  onPatch: (patch: Partial<PresetEditorState>) => void
  draft: TeammateConfig
  team: AgentTeam
  role: AgentTeammate["role"]
  pairText: (provider?: string, model?: string) => string
  appDefaultText: string
  catalog: ReturnType<typeof teammateModelCatalog>
  externalLabel: (presetId: string) => string
}) {
  const t = useTranslations("agentTeamsWorkspace.teammateConfig.modelField")
  const { externalPresetId, inherited, effective, provider } = useMemberModelContext({
    state,
    draft,
    team,
    role,
    catalog,
  })
  const inheritedLabel =
    inherited.source === "agent"
      ? t("inheritedAgent", { pair: pairText(inherited.provider, inherited.model) })
      : inherited.source === "team"
        ? t("inheritedTeam", { pair: pairText(inherited.provider, inherited.model) })
        : t("inheritedApp", { pair: appDefaultText })
  const model = state.model || undefined
  return (
    <TeammateModelField
      {...(provider ? { provider } : {})}
      {...(model !== undefined ? { model } : {})}
      onChange={(next) => onPatch({ providerId: next.provider ?? "", model: next.model ?? "" })}
      inheritedLabel={inheritedLabel}
      effective={effective}
      catalog={catalog}
      {...(role !== "lead" && externalPresetId
        ? { external: { agentLabel: externalLabel(externalPresetId) } }
        : {})}
    />
  )
}
