"use client"

import { useEffect, useMemo, useState } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import { AlertTriangleIcon, CircleXIcon, InfoIcon } from "lucide-react"
import { useDiagnosticToast } from "@/hooks/diagnostics/use-diagnostic-toast"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Skeleton } from "@/components/ui/skeleton"
import { ModelSelect, type ModelProviderGroup } from "@/components/shared/model-select"
import { McpToolPicker } from "@/components/workflow/editor/inspector/forms/shared/entity-picker"
import { listKnowledgeBases } from "@/lib/db/knowledge-bases"
import { listEnabledMcpServers } from "@/lib/db/mcp-servers"
import { listEnabledPlugins } from "@/lib/db/plugins"
import { newWorkflowId } from "@/lib/db/workflows"
import { readFileText } from "@/lib/utils/common-helpers"
import {
  pluginToolNames,
  resolverWithChoices,
  type DifyImportChoices,
} from "@/lib/workflow/portability/dify-bindings"
import { importDifyDsl, preflightDifyDslImport } from "@/lib/workflow/portability/dify-import"
import type {
  DifyImportBinding,
  DifyImportIssue,
  DifyImportPreflight,
  DifyImportWarning,
  DifyToolBinding,
} from "@/types/workflow/dify-import"

type BindingOf<Kind extends DifyImportBinding["kind"]> = Extract<DifyImportBinding, { kind: Kind }>

const NO_CHOICES: DifyImportChoices = { models: {}, tools: {}, knowledge: {} }

/** Reported next to the choice that resolves them, not in the list of problems. */
const CHOICE_BLOCKERS: ReadonlySet<DifyImportIssue["code"]> = new Set([
  "missing_model",
  "missing_tool",
  "missing_knowledge",
])

interface CheckedFile {
  source: string
  choices: DifyImportChoices
  result: DifyImportPreflight
}

export interface DifyImportDialogProps {
  file: File
  /** Files that follow this one. */
  remaining: number
  folderId: string
  /** The file was imported or set aside. */
  onClose: () => void
}

/**
 * Shows what importing a Dify export would do before anything is written: what
 * blocks it, what it leaves out, and which local model, tool or knowledge base
 * stands in for each of Dify's.
 */
export function DifyImportDialog({ file, remaining, folderId, onClose }: DifyImportDialogProps) {
  const t = useTranslations("workflows.library.difyImport")
  const showDiagnosticToast = useDiagnosticToast()
  const [workflowId] = useState(newWorkflowId)
  const [choices, setChoices] = useState(NO_CHOICES)
  const [checked, setChecked] = useState<CheckedFile>()
  const [readFailed, setReadFailed] = useState(false)
  const [importing, setImporting] = useState(false)

  useEffect(() => {
    let current = true
    const check = async () => {
      const source = await readFileText(file)
      const resolver = resolverWithChoices(choices)
      const result = await preflightDifyDslImport(source, { workflowId, resolver })
      if (current) setChecked({ source, choices, result })
    }
    check().catch(() => {
      if (current) setReadFailed(true)
    })
    return () => {
      current = false
    }
  }, [file, choices, workflowId])

  const result = checked?.result
  const checking = checked?.choices !== choices
  const missing = result?.bindings.filter((binding) => !binding.target).length ?? 0
  const blockers = result?.blockers.filter((issue) => !CHOICE_BLOCKERS.has(issue.code)) ?? []
  const steps = result?.workflow?.nodes ?? []

  const handleImport = async () => {
    if (!checked || !result?.ok || checking || importing) return
    setImporting(true)
    try {
      await importDifyDsl(checked.source, {
        workflowId,
        folderId,
        resolver: resolverWithChoices(choices),
      })
      toast.success(t("imported", { name: result.workflow?.name ?? file.name }))
      onClose()
    } catch (error) {
      showDiagnosticToast(error, { source: "workflow", title: t("importFailed") })
      setImporting(false)
    }
  }

  const status = readFailed
    ? t("status.unreadable")
    : !result
      ? t("status.checking")
      : blockers.length > 0
        ? t("status.blocked", { count: blockers.length })
        : missing > 0
          ? t("status.choose", { count: missing })
          : t("status.ready")

  return (
    <Dialog open onOpenChange={(open) => (open || importing ? undefined : onClose())}>
      <DialogContent
        className="flex flex-col overflow-hidden sm:max-w-xl"
        data-testid="dify-import-dialog"
      >
        <DialogHeader>
          <DialogTitle>{t("title")}</DialogTitle>
          <DialogDescription className="break-words">
            {t("description", { file: file.name })}
            {remaining > 0 ? ` ${t("remaining", { count: remaining })}` : null}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-1">
          {result?.workflow ? (
            <div className="flex min-w-0 flex-wrap items-center gap-2 text-sm">
              <span className="min-w-0 font-medium break-words">{result.workflow.name}</span>
              <Badge variant="secondary">
                {result.appMode === "chatflow" ? t("mode.chatflow") : t("mode.workflow")}
              </Badge>
              {result.ok ? (
                <span className="text-muted-foreground">{t("steps", { count: steps.length })}</span>
              ) : null}
            </div>
          ) : null}
          <p role="status" className="text-sm text-muted-foreground" data-testid="dify-status">
            {status}
          </p>
        </div>

        <div className="-mx-6 min-h-0 flex-1 space-y-4 overflow-y-auto px-6 py-1">
          {!result && !readFailed ? <Skeleton className="h-24 w-full" /> : null}

          <IssueList kind="blockers" issues={blockers} />

          {result && result.bindings.length > 0 ? (
            <section className="space-y-3" aria-label={t("bindings.title")}>
              <div>
                <h3 className="text-sm font-medium">{t("bindings.title")}</h3>
                <p className="text-xs text-muted-foreground">{t("bindings.description")}</p>
              </div>
              {result.bindings.map((binding) => (
                <BindingRow
                  key={binding.key}
                  binding={binding}
                  onChange={(change) => setChoices((previous) => change(previous))}
                />
              ))}
            </section>
          ) : null}

          <IssueList kind="warnings" issues={result?.warnings ?? []} />

          {result?.workflow ? (
            <ul className="space-y-1 text-xs text-muted-foreground">
              {steps.some((step) => step.type.startsWith("ai.")) ? (
                <li className="flex gap-2">
                  <InfoIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                  {t("notes.apiKey")}
                </li>
              ) : null}
              {steps.some((step) => step.data.params.piiGate) ? (
                <li className="flex gap-2">
                  <InfoIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                  {t("notes.masking")}
                </li>
              ) : null}
            </ul>
          ) : null}
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose} disabled={importing}>
            {remaining > 0 ? t("skip") : t("cancel")}
          </Button>
          <Button
            type="button"
            onClick={() => void handleImport()}
            disabled={!result?.ok || checking || importing}
            data-testid="dify-import-confirm"
          >
            {importing ? t("importing") : t("import")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** One line per problem, with the steps it was found on. */
function IssueList({
  kind,
  issues,
}: {
  kind: "blockers" | "warnings"
  issues: ReadonlyArray<DifyImportIssue | DifyImportWarning>
}) {
  const t = useTranslations("workflows.library.difyImport")
  if (issues.length === 0) return null
  const lines = new Map<string, Set<string>>()
  for (const issue of issues) {
    const text = t(`issues.${issue.reason}`, issue.values)
    const nodes = lines.get(text) ?? new Set<string>()
    if (issue.node) nodes.add(issue.node)
    lines.set(text, nodes)
  }
  const Icon = kind === "blockers" ? CircleXIcon : AlertTriangleIcon
  return (
    <Alert
      variant={kind === "blockers" ? "destructive" : "default"}
      role="group"
      aria-label={t(`${kind}.title`)}
      data-testid={`dify-${kind}`}
    >
      <Icon aria-hidden="true" />
      <AlertTitle>{t(`${kind}.title`)}</AlertTitle>
      <AlertDescription>
        <p>{t(`${kind}.description`)}</p>
        <ul className="list-disc space-y-1 pl-4">
          {[...lines].map(([text, nodes]) => (
            <li key={text} className="break-words">
              {text}
              {nodes.size > 0 ? (
                <span className="block text-xs opacity-80">
                  {t("usedBy", { steps: [...nodes].join(", ") })}
                </span>
              ) : null}
            </li>
          ))}
        </ul>
      </AlertDescription>
    </Alert>
  )
}

type ChangeChoices = (change: (previous: DifyImportChoices) => DifyImportChoices) => void

/** A workflow step has its own API key, so a provider without one can be chosen too. */
const withoutSetupLock = (group: ModelProviderGroup): ModelProviderGroup => ({
  ...group,
  availability: undefined,
})

function BindingRow({
  binding,
  onChange,
}: {
  binding: DifyImportBinding
  onChange: ChangeChoices
}) {
  const t = useTranslations("workflows.library.difyImport")
  const name =
    binding.kind === "model"
      ? binding.model
      : binding.kind === "tool"
        ? binding.toolName
        : binding.datasetId
  return (
    <div
      role="group"
      aria-label={`${t(`bindings.${binding.kind}`)} ${name}`}
      className="space-y-1.5"
      data-testid={`dify-binding-${binding.key}`}
    >
      <div className="flex min-w-0 items-center gap-2 text-sm">
        <span className="shrink-0 text-muted-foreground">{t(`bindings.${binding.kind}`)}</span>
        <span className="min-w-0 truncate font-medium" title={name}>
          {name}
        </span>
        {binding.target ? null : (
          <Badge variant="destructive" className="ml-auto shrink-0">
            {t("bindings.required")}
          </Badge>
        )}
      </div>
      {binding.kind === "model" ? (
        <ModelSelect
          provider={binding.target?.provider ?? ""}
          model={binding.target?.model ?? ""}
          placeholder={t("bindings.chooseModel")}
          className="h-9 w-full justify-start gap-2 rounded-md bg-(--control-fill) px-3 text-sm text-foreground hover:bg-(--control-fill-hover) [&>svg:last-child]:ml-auto"
          align="start"
          side="bottom"
          adaptProviderGroup={withoutSetupLock}
          onSelect={({ providerId, modelId }) =>
            onChange((previous) => ({
              ...previous,
              models: {
                ...previous.models,
                [binding.key]: { provider: providerId, model: modelId },
              },
            }))
          }
        />
      ) : binding.kind === "tool" ? (
        <ToolChoice binding={binding} onChange={onChange} />
      ) : (
        <KnowledgeChoice binding={binding} onChange={onChange} />
      )}
      <p className="text-xs text-muted-foreground">
        {t("usedBy", { steps: binding.nodes.join(", ") })}
      </p>
    </div>
  )
}

function KnowledgeChoice({
  binding,
  onChange,
}: {
  binding: BindingOf<"knowledge">
  onChange: ChangeChoices
}) {
  const t = useTranslations("workflows.library.difyImport")
  const rows = useLiveQuery(() => listKnowledgeBases(), [])
  if (rows?.length === 0) return <NoneAvailable text={t("bindings.noKnowledge")} />
  return (
    <Select
      value={binding.target ?? ""}
      onValueChange={(id) =>
        onChange((previous) => ({
          ...previous,
          knowledge: { ...previous.knowledge, [binding.key]: id },
        }))
      }
    >
      <SelectTrigger className="w-full" aria-label={t("bindings.chooseKnowledge")}>
        <SelectValue placeholder={t("bindings.chooseKnowledge")} />
      </SelectTrigger>
      <SelectContent>
        {rows?.map((row) => (
          <SelectItem key={row.id} value={row.id}>
            {row.name}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

const pluginToolValue = (pluginId: string, toolName: string) =>
  JSON.stringify(["plugin", pluginId, toolName])
const serverValue = (serverId: string) => JSON.stringify(["mcp", serverId])

/** A plugin's tool, or an MCP server and then one of its tools. */
function ToolChoice({
  binding,
  onChange,
}: {
  binding: BindingOf<"tool">
  onChange: ChangeChoices
}) {
  const t = useTranslations("workflows.library.difyImport")
  const { key, target } = binding
  const plugins = useLiveQuery(() => listEnabledPlugins(), [])
  const servers = useLiveQuery(() => listEnabledMcpServers(), [])
  const [serverId, setServerId] = useState(target?.kind === "mcp" ? target.serverId : "")
  const pluginTools = useMemo(
    () =>
      plugins?.flatMap((plugin) =>
        pluginToolNames(plugin.manifest).map((name) => ({
          value: pluginToolValue(plugin.id, name),
          label: `${plugin.name} · ${name}`,
        }))
      ) ?? [],
    [plugins]
  )

  const choose = (tool: DifyToolBinding | undefined) =>
    onChange((previous) => {
      const tools = { ...previous.tools }
      if (tool) tools[key] = tool
      else delete tools[key]
      return { ...previous, tools }
    })
  const pick = (value: string) => {
    const [kind, id, toolName] = JSON.parse(value) as string[]
    setServerId(kind === "mcp" ? id : "")
    choose(kind === "plugin" ? { kind, pluginId: id, toolName } : undefined)
  }

  if (plugins && servers && pluginTools.length === 0 && servers.length === 0) {
    return <NoneAvailable text={t("bindings.noTools")} />
  }
  const value = serverId
    ? serverValue(serverId)
    : target?.kind === "plugin"
      ? pluginToolValue(target.pluginId, target.toolName)
      : ""
  return (
    <div className="space-y-1.5">
      <Select value={value} onValueChange={pick}>
        <SelectTrigger className="w-full" aria-label={t("bindings.chooseTool")}>
          <SelectValue placeholder={t("bindings.chooseTool")} />
        </SelectTrigger>
        <SelectContent>
          {pluginTools.length > 0 ? (
            <SelectGroup>
              <SelectLabel>{t("bindings.pluginTools")}</SelectLabel>
              {pluginTools.map((tool) => (
                <SelectItem key={tool.value} value={tool.value}>
                  {tool.label}
                </SelectItem>
              ))}
            </SelectGroup>
          ) : null}
          {servers && servers.length > 0 ? (
            <SelectGroup>
              <SelectLabel>{t("bindings.mcpServers")}</SelectLabel>
              {servers.map((server) => (
                <SelectItem key={server.id} value={serverValue(server.id)}>
                  {server.name}
                </SelectItem>
              ))}
            </SelectGroup>
          ) : null}
        </SelectContent>
      </Select>
      {serverId ? (
        <McpToolPicker
          id={`dify-tool-${key}`}
          serverId={serverId}
          value={target?.kind === "mcp" ? target.toolName : ""}
          onChange={(toolName) =>
            choose(toolName ? { kind: "mcp", serverId, toolName } : undefined)
          }
        />
      ) : null}
      <p className="text-xs text-muted-foreground">{t("bindings.toolHint")}</p>
    </div>
  )
}

function NoneAvailable({ text }: { text: string }) {
  return <p className="rounded-md border border-dashed px-3 py-2 text-sm">{text}</p>
}
