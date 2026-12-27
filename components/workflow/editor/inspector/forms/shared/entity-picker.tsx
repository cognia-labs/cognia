"use client"

/**
 * EntityPicker — a searchable combobox for selecting an entity id (character,
 * team, skill, workflow, MCP server, plugin, twin) inside inspector forms.
 *
 * Built on the shared `components/ui/combobox.tsx` primitive (base-ui) so it
 * gets in-list text filtering for free. An optional "use expression" toggle
 * swaps the combobox for an {@link ExpressionField}, so authors can bind a
 * `{{ … }}` value — and so the field stays usable in web mode where the
 * backing Dexie tables can be empty (no options to pick from).
 *
 * Wrappers (`CharacterPicker`, `SquadPicker`, …) keep the original
 * `{ id, value, onChange, allowEmpty? }` signature the inspector forms already
 * call, so existing call sites swap in mechanically.
 */

import { useEffect, useMemo, useState, useSyncExternalStore } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import { useTranslations } from "next-intl"
import { Code2, ListChecks } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
} from "@/components/ui/combobox"
import { listCharacters } from "@/lib/db/characters"
import { listTeams } from "@/lib/db/teams"
import { listSkills } from "@/lib/db/skills"
import { getMcpServer, listMcpServers } from "@/lib/db/mcp-servers"
import { listPlugins } from "@/lib/db/plugins"
import { listWorkflows } from "@/lib/db/workflows"
import { listTwins } from "@/lib/db/twins"
import { listKnowledgeBases } from "@/lib/db/knowledge-bases"
import { listAdapterInstances } from "@/lib/db/adapter-instances"
import { usePort } from "@/hooks/modules/use-port"
import { discoverMcpServerViaSidecar } from "@/lib/mcp/discovery"
import { isTauri } from "@/lib/tauri"
import { ModelField, withoutSetupLock } from "@/components/shared/model-field"
import { listBuiltinTools } from "@/lib/settings/builtin-tools"
import { SDK_NATIVE_TOOL_NAMES } from "@/lib/workflow/editor/agent-tool-names"
import { resolveDispatchableSubagents } from "@/lib/agent/builtin-catalog/projection"
import { useExternalAgentStore } from "@/stores/agent/external-agent-store"
import { MultiEntityPicker } from "./multi-entity-picker"

export interface EntityOption {
  value: string
  label: string
}

export interface EntityPickerProps {
  id: string
  value: string
  onChange: (value: string) => void
  options: EntityOption[]
  /** Trigger placeholder when nothing is selected. */
  placeholder?: string
  /** When set, prepends a "none" item that clears the value. */
  allowEmpty?: boolean
  /** Label for the "none" item (defaults to a translated "None"). */
  noneLabel?: string
  /** Offer a toggle to type a raw value / `{{ expression }}` instead. */
  allowExpression?: boolean
}

const NONE_VALUE = "__none__"

/** True when the value can't be represented as a pick (an expression or an
 * id the current options don't contain). Such values default to text mode. */
function looksLikeExpression(value: string): boolean {
  return value.includes("{{")
}

export function EntityPicker({
  id,
  value,
  onChange,
  options,
  placeholder,
  allowEmpty = false,
  noneLabel,
  allowExpression = false,
}: EntityPickerProps) {
  const t = useTranslations("workflows.forms.pickers")
  const [open, setOpen] = useState(false)
  const [manual, setManual] = useState(() => allowExpression && looksLikeExpression(value))

  const selectedLabel = useMemo(() => {
    const hit = options.find((o) => o.value === value)
    return hit?.label ?? value
  }, [options, value])

  if (manual) {
    return (
      <RawValueInput
        id={id}
        value={value}
        onChange={onChange}
        label={placeholder}
        onUsePicker={allowExpression ? () => setManual(false) : undefined}
      />
    )
  }

  return (
    <div className="space-y-1.5">
      <Combobox
        value={value || ""}
        onValueChange={(next: string | null) => {
          onChange(next === NONE_VALUE || next === null ? "" : next)
          setOpen(false)
        }}
        open={open}
        onOpenChange={setOpen}
      >
        <ComboboxInput
          id={id}
          placeholder={selectedLabel || placeholder}
          aria-label={placeholder}
        />
        <ComboboxContent>
          <ComboboxList>
            <ComboboxEmpty>{t("noResults")}</ComboboxEmpty>
            {allowEmpty ? (
              <ComboboxItem value={NONE_VALUE}>{noneLabel ?? t("none")}</ComboboxItem>
            ) : null}
            {options.map((o) => (
              <ComboboxItem key={o.value} value={o.value}>
                {o.label}
              </ComboboxItem>
            ))}
          </ComboboxList>
        </ComboboxContent>
      </Combobox>
      {allowExpression ? <UseExpressionButton id={id} onClick={() => setManual(true)} /> : null}
    </div>
  )
}

/** The field as text: an expression, or an id the pickers do not list. */
function RawValueInput({
  id,
  value,
  onChange,
  label,
  onUsePicker,
}: {
  id: string
  value: string
  onChange: (value: string) => void
  label: string | undefined
  onUsePicker: (() => void) | undefined
}) {
  const t = useTranslations("workflows.forms.pickers")
  return (
    <div className="space-y-1.5">
      <Input
        id={id}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        aria-label={label}
        placeholder={
          /* i18n-exempt: example node-output template, not UI prose */ "{{ $node['id'].field }}"
        }
        className="font-mono"
      />
      {onUsePicker ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-6 px-1 text-xs text-muted-foreground"
          onClick={onUsePicker}
          data-testid={`${id}-use-picker`}
        >
          <ListChecks className="mr-1 h-3 w-3" />
          {t("usePicker")}
        </Button>
      ) : null}
    </div>
  )
}

function UseExpressionButton({ id, onClick }: { id: string; onClick: () => void }) {
  const t = useTranslations("workflows.forms.pickers")
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      className="h-6 px-1 text-xs text-muted-foreground"
      onClick={onClick}
      data-testid={`${id}-use-expression`}
    >
      <Code2 className="mr-1 h-3 w-3" />
      {t("useExpression")}
    </Button>
  )
}

// ── Entity-specific wrappers (Dexie-backed) ───────────────────────────────────

interface WrapperProps {
  id: string
  value: string
  onChange: (value: string) => void
  allowEmpty?: boolean
  allowExpression?: boolean
}

// ── Registry-backed agent pickers ────────────────────────────────────────────
//
// These five fields used to be free-text `<Input>`s while the registry that
// knows the legal values sat one import away. `model` in particular had to be
// typed by hand into three separate forms while the composer, the settings
// defaults page and the eval runner all shared one picker.

/**
 * The model a step runs on. A pick names the provider as well; a typed value or
 * an expression names only the model, and the caller decides what becomes of
 * the provider it had.
 */
export function ModelPicker({
  id,
  model,
  provider,
  onChange,
  label,
  emptyLabel,
  required,
  bringsOwnKey = false,
}: {
  id: string
  model: string
  provider: string
  onChange: (model: string, provider?: string) => void
  /** What this model is for, when a step has more than one. */
  label?: string
  /** What an empty field means, when it is not the app's default model. */
  emptyLabel?: string
  /** The step cannot run without a model, so a picked one cannot be cleared. */
  required?: boolean
  /** The step has its own API key field, so a provider without one can be picked. */
  bringsOwnKey?: boolean
}) {
  const t = useTranslations("workflows.forms.pickers")
  const name = label ?? t("model")
  const [manual, setManual] = useState(() => looksLikeExpression(model))
  if (manual) {
    return (
      <RawValueInput
        id={id}
        value={model}
        onChange={onChange}
        label={name}
        onUsePicker={() => setManual(false)}
      />
    )
  }
  return (
    <div className="space-y-1.5">
      <ModelField
        id={id}
        label={name}
        provider={provider}
        model={model}
        emptyLabel={emptyLabel ?? t("modelDefault")}
        required={required}
        adaptProviderGroup={bringsOwnKey ? withoutSetupLock : undefined}
        onChange={(choice) =>
          choice ? onChange(choice.modelId, choice.providerId) : onChange("", "")
        }
      />
      <UseExpressionButton id={id} onClick={() => setManual(true)} />
    </div>
  )
}

/**
 * Subagents that can actually be dispatched: built-ins, plugin-contributed
 * ones and user templates, resolved through the same function the dispatch
 * path uses. `hidden` defs stay dispatchable but are filtered out of pickers,
 * which is the OpenCode semantic the resolver documents.
 */
export function SubagentPicker({ allowExpression = true, ...props }: WrapperProps) {
  const t = useTranslations("workflows.forms.pickers")
  const options = useMemo(
    () =>
      resolveDispatchableSubagents()
        .filter((x) => !x.def.hidden)
        .map((x) => ({ value: x.id, label: x.def.name ?? x.id })),
    []
  )
  return (
    <EntityPicker
      {...props}
      options={options}
      placeholder={t("subagent")}
      allowExpression={allowExpression}
    />
  )
}

/** Configured external coding agents (Codex, OpenCode, Claude Code, ...). */
export function ExternalAgentPicker({ allowExpression = true, ...props }: WrapperProps) {
  const t = useTranslations("workflows.forms.pickers")
  // Select the raw record, derive outside the store. `selectEnabledAgents`
  // builds a fresh array (and fresh hydrated objects) on every call, so passing
  // it straight to `useStore` makes useSyncExternalStore see a new snapshot
  // each render and loop until React bails with "Maximum update depth".
  // Enabled, not connected: a delegation target the user has configured is a
  // legal choice even while the host that runs it is offline.
  const agentsById = useExternalAgentStore((s) => s.agents)
  const options = useMemo(
    () =>
      Object.values(agentsById ?? {})
        .filter((a) => a.enabled)
        .map((a) => ({ value: a.id, label: a.name || a.id })),
    [agentsById]
  )
  return (
    <EntityPicker
      {...props}
      options={options}
      placeholder={t("externalAgent")}
      allowExpression={allowExpression}
    />
  )
}

interface MultiWrapperProps {
  id: string
  value: readonly string[]
  onChange: (next: string[]) => void
}

interface ToolPickerProps extends MultiWrapperProps {
  /** What an empty list means for this field. Defaults to "unrestricted". */
  emptyHint?: string
}

/**
 * Tool names an agent turn may use. Two registries feed it: the SDK's own
 * native tools, which cannot be derived and are listed in
 * `agent-tool-names.ts`, and every entry in `builtin-tools-data.json`. Free
 * entry stays open for plugin tools the host has not loaded yet.
 */
export function ToolPicker({ emptyHint, ...props }: ToolPickerProps) {
  const t = useTranslations("workflows.forms.pickers")
  const options = useMemo(
    () => [
      ...SDK_NATIVE_TOOL_NAMES.map((name) => ({ value: name, label: name })),
      ...listBuiltinTools().map((tool) => ({ value: tool.name, label: tool.name })),
    ],
    []
  )
  return (
    <MultiEntityPicker
      {...props}
      options={options}
      placeholder={t("tool")}
      emptyHint={emptyHint ?? t("toolsUnrestricted")}
    />
  )
}

/** Multi-select over the same skill rows `SkillPicker` reads. */
export function SkillMultiPicker(props: MultiWrapperProps) {
  const t = useTranslations("workflows.forms.pickers")
  const rows = useLiveQuery(() => listSkills(), [])
  const options = useMemo(() => rows?.map((s) => ({ value: s.id, label: s.name })) ?? [], [rows])
  return <MultiEntityPicker {...props} options={options} placeholder={t("skill")} />
}

/** Multi-select over the same MCP server rows `McpServerPicker` reads. */
export function McpServerMultiPicker(props: MultiWrapperProps) {
  const t = useTranslations("workflows.forms.pickers")
  const rows = useLiveQuery(() => listMcpServers(), [])
  const options = useMemo(
    () => rows?.map((s) => ({ value: s.id, label: s.name ?? s.id })) ?? [],
    [rows]
  )
  return <MultiEntityPicker {...props} options={options} placeholder={t("mcpServer")} />
}

/** Multi-select over the reusable Agent knowledge bases. */
export function KnowledgeBaseMultiPicker(props: MultiWrapperProps) {
  const t = useTranslations("workflows.forms.pickers")
  const rows = useLiveQuery(() => listKnowledgeBases(), [])
  const options = useMemo(() => rows?.map((kb) => ({ value: kb.id, label: kb.name })) ?? [], [rows])
  return <MultiEntityPicker {...props} options={options} placeholder={t("knowledgeBase")} />
}

export function CharacterPicker({ allowExpression = true, ...props }: WrapperProps) {
  const t = useTranslations("workflows.forms.pickers")
  const rows = useLiveQuery(() => listCharacters(), [])
  const options = useMemo(() => rows?.map((c) => ({ value: c.id, label: c.name })) ?? [], [rows])
  return (
    <EntityPicker
      {...props}
      options={options}
      placeholder={t("character")}
      allowExpression={allowExpression}
    />
  )
}

/** Group chats (Rooms, the `teams` table): what `action.team.update` patches. */
export function GroupChatPicker({ allowExpression = true, ...props }: WrapperProps) {
  const t = useTranslations("workflows.forms.pickers")
  const rows = useLiveQuery(() => listTeams(), [])
  const options = useMemo(() => rows?.map((r) => ({ value: r.id, label: r.name })) ?? [], [rows])
  return (
    <EntityPicker
      {...props}
      options={options}
      placeholder={t("groupChat")}
      allowExpression={allowExpression}
    />
  )
}

const NO_SQUADS: readonly { id: string; name: string }[] = []
const noSubscription = () => () => {}

/**
 * Squads, through the squads module's `squad-directory` port: the ids the
 * Squad nodes' executors look up (run, status, delegate, message, task
 * dispatch, the "Squad finished" trigger).
 */
export function SquadPicker({ allowExpression = true, ...props }: WrapperProps) {
  const t = useTranslations("workflows.forms.pickers")
  const directory = usePort("squad-directory")
  const squads = useSyncExternalStore(
    directory ? directory.subscribe : noSubscription,
    directory ? directory.list : () => NO_SQUADS,
    () => NO_SQUADS
  )
  const options = useMemo(() => squads.map((s) => ({ value: s.id, label: s.name })), [squads])
  return (
    <EntityPicker
      {...props}
      options={options}
      placeholder={t("squad")}
      allowExpression={allowExpression}
    />
  )
}

export function SkillPicker({
  allowEmpty = false,
  allowExpression = true,
  ...props
}: WrapperProps) {
  const t = useTranslations("workflows.forms.pickers")
  const rows = useLiveQuery(() => listSkills(), [])
  const options = useMemo(() => rows?.map((s) => ({ value: s.id, label: s.name })) ?? [], [rows])
  return (
    <EntityPicker
      {...props}
      options={options}
      placeholder={allowEmpty ? t("skillNew") : t("skill")}
      allowEmpty={allowEmpty}
      noneLabel={t("skillNoneItem")}
      allowExpression={allowExpression}
    />
  )
}

export function McpServerPicker({ allowExpression = true, ...props }: WrapperProps) {
  const t = useTranslations("workflows.forms.pickers")
  const rows = useLiveQuery(() => listMcpServers(), [])
  const options = useMemo(
    () => rows?.map((s) => ({ value: s.id, label: s.name ?? s.id })) ?? [],
    [rows]
  )
  return (
    <EntityPicker
      {...props}
      options={options}
      placeholder={t("mcpServer")}
      allowExpression={allowExpression}
    />
  )
}

/**
 * Tool selector for the `action.mcp.invokeTool` node. Probes the selected
 * server's tools via the sidecar Runtime Gateway (renderer-safe — the MCP SDK
 * never enters the static bundle) and offers them as a dropdown. Falls
 * back to free-text entry (via {@link EntityPicker}'s expression toggle) when
 * the probe is unavailable (web mode), fails, or returns nothing — so a
 * misconfigured / un-probeable server (e.g. stdio off-desktop) stays usable.
 */
export function McpToolPicker({
  serverId,
  allowExpression = true,
  probe = discoverMcpServerViaSidecar,
  ...props
}: WrapperProps & { serverId: string; probe?: typeof discoverMcpServerViaSidecar }) {
  const t = useTranslations("workflows.forms.mcpInvokeTool")
  const [state, setState] = useState<{ tools: string[]; error?: string; probed: boolean }>({
    tools: [],
    probed: false,
  })

  useEffect(() => {
    // Set state only inside the promise callbacks (never synchronously in the
    // effect body) so probing stays a clean external-system subscription.
    if (!serverId || !isTauri()) return
    let cancelled = false
    getMcpServer(serverId)
      .then((server) => (server ? probe(server) : undefined))
      .then((res) => {
        if (cancelled) return
        if (!res) setState({ tools: [], probed: true })
        else if (res.ok) setState({ tools: res.tools.map((x) => x.name), probed: true })
        else setState({ tools: [], error: res.error ?? "probe failed", probed: true })
      })
      .catch((err) => {
        if (cancelled) return
        setState({
          tools: [],
          error: err instanceof Error ? err.message : String(err),
          probed: true,
        })
      })
    return () => {
      cancelled = true
    }
  }, [serverId, probe])

  const options = useMemo(() => state.tools.map((n) => ({ value: n, label: n })), [state.tools])

  return (
    <div className="space-y-1">
      <EntityPicker
        {...props}
        options={options}
        placeholder={t("toolName.placeholder")}
        allowExpression={allowExpression}
      />
      {state.error ? (
        <p className="text-xs text-muted-foreground" data-testid="mcp-tool-error">
          {t("toolName.probeError")}
        </p>
      ) : null}
      {state.probed && !state.error && serverId && options.length === 0 ? (
        <p className="text-xs text-muted-foreground" data-testid="mcp-tool-empty">
          {t("toolName.empty")}
        </p>
      ) : null}
    </div>
  )
}

export function PluginPicker({ allowExpression = true, ...props }: WrapperProps) {
  const t = useTranslations("workflows.forms.pickers")
  const rows = useLiveQuery(() => listPlugins(), [])
  const options = useMemo(
    () => rows?.map((p) => ({ value: p.id, label: p.name ?? p.id })) ?? [],
    [rows]
  )
  return (
    <EntityPicker
      {...props}
      options={options}
      placeholder={t("plugin")}
      allowExpression={allowExpression}
    />
  )
}

export function SubworkflowPicker({ allowExpression = true, ...props }: WrapperProps) {
  const t = useTranslations("workflows.forms.pickers")
  const rows = useLiveQuery(() => listWorkflows(), [])
  const options = useMemo(() => rows?.map((w) => ({ value: w.id, label: w.name })) ?? [], [rows])
  return (
    <EntityPicker
      {...props}
      options={options}
      placeholder={t("subworkflow")}
      allowExpression={allowExpression}
    />
  )
}

export function AdapterInstancePicker({ allowExpression = true, ...props }: WrapperProps) {
  const t = useTranslations("workflows.forms.pickers")
  const rows = useLiveQuery(() => listAdapterInstances(), [])
  const options = useMemo(
    () => rows?.map((a) => ({ value: a.id, label: `${a.displayName} (${a.type})` })) ?? [],
    [rows]
  )
  return (
    <EntityPicker
      {...props}
      options={options}
      placeholder={t("adapterInstance")}
      allowExpression={allowExpression}
    />
  )
}

export function TwinPicker({ allowExpression = true, ...props }: WrapperProps) {
  const t = useTranslations("workflows.forms.pickers")
  const rows = useLiveQuery(() => listTwins(), [])
  const options = useMemo(() => rows?.map((tw) => ({ value: tw.id, label: tw.name })) ?? [], [rows])
  return (
    <EntityPicker
      {...props}
      options={options}
      placeholder={t("twin")}
      allowExpression={allowExpression}
    />
  )
}
