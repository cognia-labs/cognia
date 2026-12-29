"use client"

/**
 * Import memories from a JSON bundle or a Markdown list, after reviewing them.
 *
 * What the preview shows is what applying it does: each entry lands in the
 * namespace shown, every conflict can be opened and decided, and nothing is
 * merged behind the user's back (`planMemoryImport` + the `import` command).
 * An entry whose workspace is unknown here waits for a target; it is never
 * turned into a global memory.
 */

import { useMemo, useRef, useState, type ChangeEvent } from "react"
import { useTranslations } from "next-intl"
import { UploadIcon } from "lucide-react"
import { toast } from "sonner"
import { hasNoLeakingPii } from "@cognia/redact"
import {
  planMemoryImport,
  previewMemoryImport,
  type MemoryImportConflictChoice,
  type MemoryImportPreviewItem,
  type MemoryImportStep,
  type MemoryImportTarget,
} from "@cognia/memory/write"

import type { Memory } from "@cognia/plugin-contract/types/memory/memory"
import type { UseMemoryCommandResult } from "@/hooks/memory/use-memory-command"
import { newMemoryId } from "@/lib/db/memories"
import type { ManageMemoryCommand } from "@/lib/memory/control-plane/manage"
import { PageStepper } from "@/components/shared/page-stepper"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { DialogFooter } from "@/components/ui/dialog"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Textarea } from "@/components/ui/textarea"

type ImportScopeChoice = "preserve" | "global" | "workspace"
type StepOutcome = "created" | "updated" | "queued" | "failed"

const PAGE_SIZE = 20
const CONFLICT_CHOICES: ReadonlyArray<{
  value: MemoryImportConflictChoice
  label: "skip" | "keepBoth" | "overwrite"
}> = [
  { value: "skip", label: "skip" },
  { value: "keep-both", label: "keepBoth" },
  { value: "overwrite", label: "overwrite" },
]

export interface MemoryImportPanelProps {
  allMemories: readonly Memory[]
  projectNames: Readonly<Record<string, string>>
  onCommand: UseMemoryCommandResult["send"]
  onClose: () => void
}

export function MemoryImportPanel({
  allMemories,
  projectNames,
  onCommand,
  onClose,
}: MemoryImportPanelProps) {
  const t = useTranslations("memory.portability.import")
  const tPortability = useTranslations("memory.portability")
  const tTypes = useTranslations("memory.types")
  const tScopes = useTranslations("memory.scopes")

  const [raw, setRaw] = useState("")
  const [scope, setScope] = useState<ImportScopeChoice>("preserve")
  const [targetProjectId, setTargetProjectId] = useState("")
  const [projectTargets, setProjectTargets] = useState<Readonly<Record<string, string>>>({})
  const [conflictDefault, setConflictDefault] = useState<MemoryImportConflictChoice>("skip")
  const [choices, setChoices] = useState<Readonly<Record<number, MemoryImportConflictChoice>>>({})
  const [page, setPage] = useState(0)
  const [importing, setImporting] = useState(false)
  // Entry index → what became of it. A retry takes only what has not landed.
  const [outcomes, setOutcomes] = useState<Readonly<Record<number, StepOutcome>>>({})
  // One id per entry for as long as this text is open, so a retry after a lost
  // answer cannot store the same entry twice.
  const entryIds = useRef(new Map<number, string>())

  const projects = useMemo(() => Object.entries(projectNames), [projectNames])

  const changeRaw = (text: string) => {
    setRaw(text)
    setChoices({})
    setOutcomes({})
    setPage(0)
    entryIds.current = new Map()
  }

  const preview = useMemo(() => {
    if (!raw.trim()) return null
    const redirectTo: MemoryImportTarget | undefined =
      scope === "preserve"
        ? undefined
        : scope === "workspace"
          ? { scope, projectId: targetProjectId || undefined }
          : { scope }
    return previewMemoryImport(raw, allMemories, {
      redirectTo,
      knownProjectIds: projects.map(([id]) => id),
      projectTargets,
      isPiiSafe: hasNoLeakingPii,
      allowSensitiveTopics: false,
    })
  }, [raw, allMemories, scope, targetProjectId, projects, projectTargets])

  const steps = useMemo(
    () =>
      preview?.ok
        ? planMemoryImport(preview, (item) => choices[item.index] ?? conflictDefault).filter(
            (step) => (outcomes[step.item.index] ?? "failed") === "failed"
          )
        : [],
    [preview, choices, conflictDefault, outcomes]
  )
  const failedCount = Object.values(outcomes).filter((outcome) => outcome === "failed").length

  const idOf = (index: number) => {
    const known = entryIds.current.get(index)
    if (known) return known
    const id = newMemoryId()
    entryIds.current.set(index, id)
    return id
  }

  const apply = async () => {
    if (!preview?.ok || steps.length === 0 || importing) return
    setImporting(true)
    const settled: Record<number, StepOutcome> = { ...outcomes }
    const tally = { created: 0, updated: 0, queued: 0, failed: 0 }
    try {
      for (const step of steps) {
        const { index } = step.item
        const partner =
          step.kind === "create" && step.conflictsWith && "index" in step.conflictsWith
            ? step.conflictsWith.index
            : undefined
        // Kept next to an entry that did not land, it would name nothing.
        const outcome =
          partner !== undefined && settled[partner] === "failed"
            ? "failed"
            : outcomeOf(step, await onCommand(commandFor(step, idOf)))
        settled[index] = outcome
        tally[outcome] += 1
      }
    } finally {
      setOutcomes(settled)
      setImporting(false)
    }
    const summary = t("resultToast", { ...tally, unchanged: preview.items.length - steps.length })
    if (tally.failed > 0) {
      toast.error(summary)
      return
    }
    toast.success(summary)
    changeRaw("")
    onClose()
  }

  const handleFileUpload = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    if (!file) return
    const reader = new FileReader()
    reader.onload = () => {
      if (typeof reader.result === "string") changeRaw(reader.result)
    }
    reader.readAsText(file)
  }

  const pageCount = Math.max(1, Math.ceil((preview?.items.length ?? 0) / PAGE_SIZE))
  const safePage = Math.min(page, pageCount - 1)

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Label htmlFor="mem-import-input" className="text-xs font-medium">
          {t("inputLabel")}
        </Label>
        <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-primary hover:underline">
          <UploadIcon className="size-3.5" />
          <span>{t("uploadFile")}</span>
          <input
            type="file"
            accept=".json,.md,.markdown,.txt"
            className="sr-only"
            onChange={handleFileUpload}
            data-testid="memory-import-file"
          />
        </label>
      </div>

      <Textarea
        id="mem-import-input"
        rows={5}
        value={raw}
        onChange={(event) => changeRaw(event.target.value)}
        placeholder={t("placeholder")}
        className="max-h-40 font-mono text-xs"
        data-testid="memory-import-textarea"
      />

      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor="mem-import-scope" className="text-xs font-medium">
            {t("targetScopeLabel")}
          </Label>
          <Select value={scope} onValueChange={(v) => setScope(v as ImportScopeChoice)}>
            <SelectTrigger id="mem-import-scope" aria-label={t("targetScopeLabel")}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="preserve">{t("targetScopes.preserve")}</SelectItem>
              <SelectItem value="global">{tScopes("global")}</SelectItem>
              <SelectItem value="workspace">{tScopes("workspace")}</SelectItem>
            </SelectContent>
          </Select>
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="mem-import-conflict" className="text-xs font-medium">
            {t("conflictLabel")}
          </Label>
          <ConflictChoiceSelect
            id="mem-import-conflict"
            label={t("conflictLabel")}
            value={conflictDefault}
            onChange={(choice) => {
              setConflictDefault(choice)
              setChoices({})
            }}
          />
        </div>
      </div>

      {scope === "workspace" ? (
        <ProjectTargetSelect
          id="mem-import-workspace"
          label={tScopes("workspace")}
          projects={projects}
          value={targetProjectId}
          onChange={setTargetProjectId}
        />
      ) : null}
      {scope === "preserve"
        ? preview?.unknownProjects.map(({ id, count }) => (
            <ProjectTargetSelect
              key={id}
              id={`mem-import-source-${id}`}
              label={id ? t("unknownWorkspace", { id, count }) : t("unnamedWorkspace", { count })}
              projects={projects}
              value={projectTargets[id] ?? ""}
              onChange={(target) => setProjectTargets((prev) => ({ ...prev, [id]: target }))}
            />
          ))
        : null}

      {preview?.ok ? (
        <div className="space-y-2 rounded-md border p-2.5" data-testid="memory-import-preview">
          <div className="flex flex-wrap gap-1.5 text-xs">
            <Badge variant="secondary">{t("badges.add", { count: preview.counts.add })}</Badge>
            {preview.counts.conflict > 0 ? (
              <Badge variant="destructive">
                {t("badges.conflict", { count: preview.counts.conflict })}
              </Badge>
            ) : null}
            {preview.counts.needsTarget > 0 ? (
              <Badge variant="destructive">
                {t("badges.needsTarget", { count: preview.counts.needsTarget })}
              </Badge>
            ) : null}
            {preview.counts.duplicate > 0 ? (
              <Badge variant="outline">
                {t("badges.duplicate", { count: preview.counts.duplicate })}
              </Badge>
            ) : null}
            {preview.counts.blockedPii > 0 ? (
              <Badge variant="destructive">
                {t("badges.pii", { count: preview.counts.blockedPii })}
              </Badge>
            ) : null}
            {preview.counts.sensitive > 0 ? (
              <Badge variant="outline">
                {t("badges.sensitive", { count: preview.counts.sensitive })}
              </Badge>
            ) : null}
          </div>
          <p className="text-[11px] text-muted-foreground">{t("trustNote")}</p>
          <ul className="max-h-56 space-y-1 overflow-y-auto pr-1 text-xs">
            {preview.items.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE).map((item) => (
              <ImportRow
                key={item.index}
                item={item}
                typeLabel={tTypes(item.candidate.type)}
                scopeLabel={
                  item.candidate.projectId
                    ? (projectNames[item.candidate.projectId] ?? item.candidate.projectId)
                    : tScopes(item.candidate.scope)
                }
                outcome={outcomes[item.index]}
                choice={choices[item.index] ?? conflictDefault}
                onChoice={(choice) => setChoices((prev) => ({ ...prev, [item.index]: choice }))}
              />
            ))}
          </ul>
          {pageCount > 1 ? (
            <PageStepper
              page={safePage}
              pageCount={pageCount}
              onPage={setPage}
              previous={t("previousPage")}
              next={t("nextPage")}
              summary={t("pageSummary", {
                from: safePage * PAGE_SIZE + 1,
                to: Math.min(preview.items.length, (safePage + 1) * PAGE_SIZE),
                total: preview.items.length,
              })}
            />
          ) : null}
        </div>
      ) : preview ? (
        <p className="text-xs text-destructive" data-testid="memory-import-error">
          {t(`errors.${preview.error ?? "invalid_json"}`)}
        </p>
      ) : null}

      <DialogFooter>
        <Button type="button" variant="ghost" onClick={onClose}>
          {tPortability("cancel")}
        </Button>
        <Button
          type="button"
          disabled={steps.length === 0 || importing}
          onClick={() => void apply()}
          data-testid="memory-import-confirm"
        >
          {failedCount > 0
            ? t("retry", { count: steps.length })
            : t("confirm", { count: steps.length })}
        </Button>
      </DialogFooter>
    </div>
  )
}

function ImportRow({
  item,
  typeLabel,
  scopeLabel,
  outcome,
  choice,
  onChoice,
}: {
  item: MemoryImportPreviewItem
  typeLabel: string
  scopeLabel: string
  outcome?: StepOutcome
  choice: MemoryImportConflictChoice
  onChoice: (choice: MemoryImportConflictChoice) => void
}) {
  const t = useTranslations("memory.portability.import")
  const problem =
    outcome === "failed" ||
    item.disposition === "conflict" ||
    item.disposition === "blocked_pii" ||
    item.disposition === "needs_target"
  return (
    <li className="space-y-1.5 rounded border border-border/50 px-2 py-1.5">
      <div className="flex items-start justify-between gap-2">
        <span className="line-clamp-3 min-w-0 flex-1 break-words">{item.candidate.text}</span>
        <span className="flex shrink-0 flex-wrap items-center justify-end gap-1">
          <Badge variant="outline" className="h-4 px-1 text-[10px]">
            {scopeLabel}
          </Badge>
          <Badge variant="outline" className="h-4 px-1 text-[10px]">
            {typeLabel}
          </Badge>
          {item.candidate.archived ? (
            <Badge variant="outline" className="h-4 px-1 text-[10px]">
              {t("archived")}
            </Badge>
          ) : null}
          <Badge variant={problem ? "destructive" : "secondary"} className="h-4 px-1 text-[10px]">
            {outcome ? t(`outcomes.${outcome}`) : t(`disposition.${item.disposition}`)}
          </Badge>
        </span>
      </div>
      {item.disposition === "conflict" ? (
        <div className="flex flex-wrap items-center justify-between gap-2 border-l-2 border-border pl-2">
          <span className="line-clamp-3 min-w-0 flex-1 break-words text-muted-foreground">
            {t(item.matchedIndex === undefined ? "contradictsStored" : "contradictsEntry", {
              text: item.existingText ?? "",
            })}
          </span>
          <ConflictChoiceSelect
            label={t("conflictChoiceLabel", { text: item.candidate.text })}
            value={choice}
            onChange={onChoice}
            className="h-7 w-auto text-xs"
          />
        </div>
      ) : null}
    </li>
  )
}

function ConflictChoiceSelect({
  id,
  label,
  value,
  onChange,
  className,
}: {
  id?: string
  label: string
  value: MemoryImportConflictChoice
  onChange: (choice: MemoryImportConflictChoice) => void
  className?: string
}) {
  const t = useTranslations("memory.portability.import.conflicts")
  return (
    <Select value={value} onValueChange={(v) => onChange(v as MemoryImportConflictChoice)}>
      <SelectTrigger id={id} aria-label={label} className={className}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {CONFLICT_CHOICES.map((choice) => (
          <SelectItem key={choice.value} value={choice.value}>
            {t(choice.label)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

function ProjectTargetSelect({
  id,
  label,
  projects,
  value,
  onChange,
}: {
  id: string
  label: string
  projects: ReadonlyArray<readonly [string, string]>
  value: string
  onChange: (projectId: string) => void
}) {
  const t = useTranslations("memory.portability.import")
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id} className="text-xs font-medium">
        {label}
      </Label>
      <Select value={value} onValueChange={onChange} disabled={projects.length === 0}>
        <SelectTrigger id={id} aria-label={label}>
          <SelectValue
            placeholder={t(projects.length === 0 ? "noWorkspaces" : "chooseWorkspace")}
          />
        </SelectTrigger>
        <SelectContent>
          {projects.map(([projectId, name]) => (
            <SelectItem key={projectId} value={projectId}>
              {name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  )
}

/** The command that does exactly what the reviewed step says. */
function commandFor(step: MemoryImportStep, idOf: (index: number) => string): ManageMemoryCommand {
  const { candidate, index, effectiveReviewStatus, effectiveTrustState, effectiveSensitivity } =
    step.item
  const governance = {
    reviewStatus:
      effectiveReviewStatus === "pending_instruction"
        ? ("pending_instruction" as const)
        : ("unreviewed" as const),
    trustState:
      effectiveTrustState === "quarantined" ? ("quarantined" as const) : ("untrusted" as const),
    ...(effectiveSensitivity === "unknown" ? {} : { sensitivity: effectiveSensitivity }),
  }
  if (step.kind === "replace") {
    return {
      kind: "update",
      id: step.memoryId,
      expectedVersion: step.expectedVersion,
      patch: {
        text: candidate.text,
        tags: candidate.tags,
        importance: candidate.importance,
        ...(candidate.key ? { key: candidate.key } : {}),
        ...governance,
      },
    }
  }
  const { sensitivity: _sensitivity, provenance: _provenance, ...fields } = candidate
  const partner = step.conflictsWith
  return {
    kind: "import",
    id: idOf(index),
    ...fields,
    ...governance,
    ...(partner
      ? { conflictWithIds: ["index" in partner ? idOf(partner.index) : partner.memoryId] }
      : {}),
  }
}

function outcomeOf(
  step: MemoryImportStep,
  result: Awaited<ReturnType<MemoryImportPanelProps["onCommand"]>>
): StepOutcome {
  if (!result.ok) return "failed"
  if ("queued" in result) return "queued"
  return step.kind === "replace" ? "updated" : "created"
}
