"use client"

/**
 * Run configuration: build an {@link EvalRunConfig} (target matrix × scorer
 * subset × k × case subset) and launch it via the configured matrix runner.
 * Replaces the dashboard's hardcoded single-chat-run button. Models come from
 * the shared picker. The other target option lists (characters / teams /
 * workflows) are passed in by the parent; each falls back to a free-text id
 * input when its list is empty.
 *
 * Defaults (k, scorer selection, judge model, deterministic-only) come from
 * the eval configuration hook, so the run dialog
 * inherits whatever the user configured under Settings → Agent Eval. A cost
 * estimate (extrapolated from the dataset's most recent run) warns before an
 * expensive matrix when the settings cost guard is set.
 */

import { useCallback, useMemo, useState } from "react"
import { useTranslations } from "next-intl"
import { useRouter } from "next/navigation"
import { PlusIcon, Trash2Icon, PlayIcon, Loader2Icon, ScaleIcon, SettingsIcon } from "lucide-react"
import { cn } from "@/lib/utils"
import { Checkbox } from "@/components/ui/checkbox"
import { Button } from "@/components/ui/button"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Input } from "@/components/ui/input"
import { Progress } from "@/components/ui/progress"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { ModelField } from "@/components/shared/model-field"
import {
  runtimeAvailabilityMessageKey,
  type OperationAvailability,
  type RuntimeSnapshot,
} from "@/lib/runtime/operation-availability"
import { useRuntimeSnapshot } from "@/hooks/use-runtime-snapshot"
import { EvalTargetUnavailableError, evalTargetBlocker } from "@/lib/ai/eval/run-config"
import { useEvalRunConfiguration, type RunConfigOptions } from "@/hooks/eval/use-run-config-options"
import { useEvalRuns, useEvalCases } from "@/hooks/eval/use-eval-data"
import { useEvalRunStore } from "@/stores/eval/eval-run-store"
import type { EvalRunConfig, TargetKind, TargetSpec } from "@cognia/eval-core/domain/run-config"
import { SCORER_CATALOG } from "@cognia/eval-core/scorers/catalog"
import { ScorerPicker, expandScorerSelection } from "./scorer-picker"

export type { RunConfigOptions } from "@/hooks/eval/use-run-config-options"

interface TargetDraft {
  kind: TargetKind
  label: string
  /** teamId (team) | workflowId (workflow) | twinId (twin). Chat has none. */
  ref: string
  versionId?: string
  characterId?: string
  /** Chat and twin targets. An app default saved without a provider has none. */
  model?: string
  providerId?: string
}

const usesModel = (d: TargetDraft) => d.kind === "chat" || d.kind === "twin"

/** Whether the target names everything it needs to run. Others are left out. */
const isComplete = (d: TargetDraft) =>
  (d.kind === "chat" || Boolean(d.ref.trim())) && (!usesModel(d) || Boolean(d.model))

function draftToSpec(d: TargetDraft, _index: number, all: readonly TargetDraft[]): TargetSpec {
  const model = d.model ?? ""
  const provider = d.providerId ? { providerId: d.providerId } : {}
  if (d.kind === "chat") {
    // One model on two providers would file two runs under the same name.
    const ambiguous =
      d.providerId &&
      all.some((o) => o.kind === "chat" && o.model === model && o.providerId !== d.providerId)
    return {
      kind: "chat",
      label: d.label.trim() || (ambiguous ? `${d.providerId} / ${model}` : model),
      ...provider,
      model,
      ...(d.characterId ? { characterId: d.characterId } : {}),
    }
  }
  const label = d.label.trim() || d.ref || d.kind
  if (d.kind === "team") return { kind: "team", label, teamId: d.ref }
  if (d.kind === "workflow")
    return {
      kind: "workflow",
      label,
      workflowId: d.ref,
      ...(d.versionId?.trim() ? { versionId: d.versionId.trim() } : {}),
    }
  return { kind: "twin", label, twinId: d.ref, ...provider, model }
}

export interface RunConfigDialogProps {
  datasetId: string
  pinnedWorkflow?: { workflowId: string; versionId: string; split?: string }
  options?: RunConfigOptions
  onClose: () => void
  onComplete?: (runCount: number) => void
}

export function RunConfigDialog({
  datasetId,
  options = {},
  pinnedWorkflow,
  onClose,
  onComplete,
}: RunConfigDialogProps) {
  const t = useTranslations("eval")
  const agentRuntime = useTranslations("agentRuntime")
  const chatRuntime = useTranslations("desktop.chatRuntime")
  const runtime = useRuntimeSnapshot()
  const router = useRouter()
  const {
    evalSettings,
    defaultModel,
    deterministicOnly,
    resolvedJudgeModel,
    resolvedJudgeProvider,
    run,
  } = useEvalRunConfiguration()
  const newChatTarget: TargetDraft = {
    kind: "chat",
    label: "",
    ref: "",
    ...(defaultModel.model ? { model: defaultModel.model, providerId: defaultModel.provider } : {}),
  }

  const [targets, setTargets] = useState<TargetDraft[]>([
    pinnedWorkflow
      ? {
          kind: "workflow",
          label: pinnedWorkflow.workflowId,
          ref: pinnedWorkflow.workflowId,
          versionId: pinnedWorkflow.versionId,
        }
      : newChatTarget,
  ])
  const [k, setK] = useState(evalSettings.defaultK)
  // Judge scorers are dropped from the initial selection when no judge client
  // resolved. They used to render checked AND greyed out, which claims they
  // will run while the picker says they cannot.
  const [scorerIds, setScorerIds] = useState<string[]>(() =>
    expandScorerSelection(evalSettings.defaultScorerIds)
  )
  const [collectOnly, setCollectOnly] = useState(false)
  const [split, setSplit] = useState(pinnedWorkflow?.split ?? "")
  const [capabilities, setCapabilities] = useState("")
  const [error, setError] = useState<
    | string
    | { availability: OperationAvailability; targets: TargetDraft[]; runtime: RuntimeSnapshot }
    | null
  >(null)
  // Run state lives in the store, not here: closing this dialog used to drop
  // the AbortController while the promise kept running and writing to Dexie.
  const startRun = useEvalRunStore((st) => st.start)
  const reportProgress = useEvalRunStore((st) => st.updateProgress)
  const finishRun = useEvalRunStore((st) => st.finish)
  const cancelRun = useEvalRunStore((st) => st.cancel)
  const activeRun = useEvalRunStore((st) => st.active)
  const running = activeRun !== null
  const progress = activeRun?.progress ?? null

  const selectableScorerIds = useMemo(
    () =>
      SCORER_CATALOG.filter(
        (e) => scorerIds.includes(e.id) && (!deterministicOnly || !e.requiresLlm)
      ).map((e) => e.id),
    [scorerIds, deterministicOnly]
  )

  const judgeCount = collectOnly
    ? 0
    : SCORER_CATALOG.filter((e) => e.requiresLlm && selectableScorerIds.includes(e.id)).length

  // Estimate from completed runs. A changed judge model or set of paid
  // scorers invalidates the previous estimate. Collection only pays the target.
  const datasetRuns = useEvalRuns(datasetId)
  const cases = useEvalCases(datasetId)
  const lastRun = useMemo(() => {
    let last: (typeof datasetRuns)[number] | undefined
    for (const r of datasetRuns)
      if ((!r.status || r.status === "completed") && (!last || r.createdAt > last.createdAt))
        last = r
    return last
  }, [datasetRuns])
  const previousConfig = lastRun?.config
  const judgeChanged =
    judgeCount > 0 &&
    previousConfig &&
    (previousConfig.judgeModel !== resolvedJudgeModel ||
      previousConfig.judgeProvider !== resolvedJudgeProvider ||
      SCORER_CATALOG.some(
        (e) =>
          e.requiresLlm &&
          selectableScorerIds.includes(e.id) !== previousConfig.scorerIds.includes(e.id)
      ))
  const costAvailability =
    !judgeCount && lastRun?.targetCostStatus
      ? lastRun.targetCostStatus
      : lastRun?.metricAvailability?.cost
  const costUnavailable =
    judgeChanged || costAvailability === "unavailable" || costAvailability === "partial"
  const costPerUnit =
    lastRun && !costUnavailable
      ? (judgeCount ? lastRun.totalCostUsd : (lastRun.targetCostUsd ?? lastRun.totalCostUsd)) /
        Math.max(1, lastRun.caseCount * lastRun.k)
      : null

  const completeTargets = targets.filter(isComplete)
  const blocked = evalTargetBlocker(completeTargets.length ? completeTargets : targets, runtime)
  const launchRefusal =
    error && typeof error !== "string" && error.targets === targets && error.runtime === runtime
      ? error.availability
      : undefined
  const notice = blocked ?? launchRefusal
  const targetCount = Math.max(1, completeTargets.length)
  const estimatedCost =
    costPerUnit != null
      ? costPerUnit * Math.max(1, cases.length) * Math.max(1, k) * targetCount
      : null
  const costWarnUsd = evalSettings.costWarnUsd
  const overBudget =
    estimatedCost != null && costWarnUsd != null && costWarnUsd > 0 && estimatedCost > costWarnUsd

  // The cost guard is per-configuration: acknowledging a $3 run must not also
  // pre-approve the $30 one you get after adding two targets and raising k.
  const configKey = useMemo(
    () =>
      JSON.stringify([
        targets,
        k,
        scorerIds,
        collectOnly,
        resolvedJudgeModel,
        resolvedJudgeProvider,
        split,
        capabilities,
      ]),
    [
      targets,
      k,
      scorerIds,
      collectOnly,
      resolvedJudgeModel,
      resolvedJudgeProvider,
      split,
      capabilities,
    ]
  )
  const [ackedConfig, setAckedConfig] = useState<string | null>(null)
  const costAck = ackedConfig === configKey

  const setTarget = (i: number, patch: Partial<TargetDraft>) =>
    setTargets((cur) => cur.map((tg, idx) => (idx === i ? { ...tg, ...patch } : tg)))

  const splitCommas = (v: string): string[] =>
    v
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)

  const handleRun = useCallback(async () => {
    // Over the cost guard, the first click only asks for confirmation. The
    // button and the message below it flip to say so — see the render.
    if (overBudget && !costAck) {
      setAckedConfig(configKey)
      return
    }
    setError(null)
    try {
      const config: EvalRunConfig = {
        targets: targets.filter(isComplete).map(draftToSpec),
        ...(collectOnly
          ? { collectOnly: true, scorerIds: [] }
          : { scorerIds: selectableScorerIds }),
        k: Math.max(1, k),
        ...(split.trim() || capabilities.trim()
          ? {
              subset: {
                ...(split.trim() ? { split: split.trim() } : {}),
                ...(capabilities.trim() ? { capabilities: splitCommas(capabilities) } : {}),
              },
            }
          : {}),
      }
      if (config.targets.length === 0) {
        setError(t("runConfig.noTargets"))
        return
      }
      const controller = new AbortController()
      startRun({
        datasetId,
        label: config.targets.map((tg) => tg.label).join(", "),
        controller,
      })
      const { reports } = await run({
        datasetId,
        config,
        signal: controller.signal,
        onProgress: reportProgress,
      })
      onComplete?.(reports.length)
      onClose()
    } catch (err) {
      if (err instanceof EvalTargetUnavailableError) {
        setError({ availability: err.availability, targets, runtime })
      } else {
        setError(err instanceof Error ? err.message : String(err))
      }
    } finally {
      finishRun()
    }
  }, [
    overBudget,
    costAck,
    configKey,
    targets,
    runtime,
    selectableScorerIds,
    collectOnly,
    k,
    split,
    capabilities,
    datasetId,
    run,
    startRun,
    reportProgress,
    finishRun,
    onClose,
    onComplete,
    t,
  ])

  return (
    <div className="flex flex-col gap-3" data-testid="run-config-dialog">
      {/* Target matrix */}
      <div className="flex flex-col gap-2">
        <span className="text-sm font-medium">{t("runConfig.targets")}</span>
        {targets.map((d, i) => (
          <div key={i} className="flex flex-wrap items-center gap-2 rounded-md border p-2">
            {pinnedWorkflow ? (
              <span className="text-xs">
                {d.ref} · {d.versionId}
              </span>
            ) : (
              <>
                <NativeSelect
                  aria-label={t("runConfig.targetKind")}
                  size="sm"
                  value={d.kind}
                  onChange={(e) =>
                    setTarget(i, {
                      kind: e.target.value as TargetKind,
                      ref: "",
                      versionId: undefined,
                    })
                  }
                >
                  <NativeSelectOption value="chat">{t("runConfig.kind.chat")}</NativeSelectOption>
                  <NativeSelectOption value="team">{t("runConfig.kind.team")}</NativeSelectOption>
                  <NativeSelectOption value="workflow">
                    {t("runConfig.kind.workflow")}
                  </NativeSelectOption>
                  <NativeSelectOption value="twin">{t("runConfig.kind.twin")}</NativeSelectOption>
                </NativeSelect>
                {d.kind === "chat" ? null : (
                  <RefField
                    kind={d.kind}
                    value={d.ref}
                    options={options}
                    onChange={(v) => setTarget(i, { ref: v, versionId: undefined })}
                    label={t("runConfig.targetRef")}
                  />
                )}
                {d.kind === "workflow" && (
                  <Input
                    aria-label={t("runConfig.versionId")}
                    placeholder={t("runConfig.versionId")}
                    value={d.versionId ?? ""}
                    onChange={(e) => setTarget(i, { versionId: e.target.value })}
                    className="h-8 w-44"
                  />
                )}
              </>
            )}
            {usesModel(d) ? (
              <ModelField
                label={t(d.kind === "twin" ? "runConfig.twinModel" : "runConfig.model")}
                provider={d.providerId}
                model={d.model}
                emptyLabel={t("runConfig.chooseModel")}
                required
                onChange={(choice) =>
                  setTarget(i, { model: choice?.modelId, providerId: choice?.providerId })
                }
                className="h-8 w-52"
              />
            ) : null}
            {d.kind === "chat" && (options.characters?.length ?? 0) > 0 && (
              <NativeSelect
                aria-label={t("runConfig.character")}
                size="sm"
                value={d.characterId ?? ""}
                onChange={(e) => setTarget(i, { characterId: e.target.value || undefined })}
              >
                <NativeSelectOption value="">{t("runConfig.defaultCharacter")}</NativeSelectOption>
                {options.characters!.map((c) => (
                  <NativeSelectOption key={c.id} value={c.id}>
                    {c.name}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            )}
            <Input
              aria-label={t("runConfig.targetLabel")}
              placeholder={t("runConfig.targetLabel")}
              value={d.label}
              onChange={(e) => setTarget(i, { label: e.target.value })}
              className="h-8 w-32"
            />
            {targets.length > 1 && (
              <Button
                size="icon"
                variant="ghost"
                aria-label={t("runConfig.removeTarget")}
                onClick={() => setTargets((cur) => cur.filter((_, idx) => idx !== i))}
              >
                <Trash2Icon className="size-4" />
              </Button>
            )}
          </div>
        ))}
        {!pinnedWorkflow && (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => setTargets((cur) => [...cur, newChatTarget])}
          >
            <PlusIcon className="size-4" />
            {t("runConfig.addTarget")}
          </Button>
        )}
      </div>

      {notice && !running && (
        <p role="alert" className="text-sm text-muted-foreground">
          {notice.reason === "requires-companion" || notice.state === "requires-pairing"
            ? agentRuntime("standaloneClaudeRequiresHost")
            : chatRuntime(`states.${runtimeAvailabilityMessageKey(notice.state)}`)}
        </p>
      )}

      {targets.some((target) => target.kind === "team") ? (
        <Alert>
          <ScaleIcon />
          <AlertTitle>{t("lab.executionProfile.teamNoticeTitle")}</AlertTitle>
          <AlertDescription>{t("lab.executionProfile.teamNoticeDescription")}</AlertDescription>
        </Alert>
      ) : null}

      {/* k + subset */}
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
        <label className="flex flex-col gap-1 text-sm">
          <span>{t("runConfig.k")}</span>
          <Input
            type="number"
            min={1}
            aria-label={t("runConfig.k")}
            value={k}
            onChange={(e) => setK(Number(e.target.value) || 1)}
          />
        </label>
        <Input
          disabled={!!pinnedWorkflow}
          aria-label={t("runConfig.split")}
          placeholder={t("runConfig.split")}
          value={split}
          onChange={(e) => setSplit(e.target.value)}
        />
        <Input
          disabled={!!pinnedWorkflow}
          aria-label={t("runConfig.capabilities")}
          placeholder={t("runConfig.capabilities")}
          value={capabilities}
          onChange={(e) => setCapabilities(e.target.value)}
        />
      </div>

      {/* Judge indicator + link to settings */}
      <div className="flex items-center justify-between gap-2 rounded-md border px-2 py-1.5 text-xs">
        <span className="flex min-w-0 items-center gap-1.5">
          <ScaleIcon className="size-3.5 shrink-0" />
          <span className="truncate">
            {deterministicOnly || !judgeCount
              ? t("judge.deterministic")
              : t("judge.using", {
                  model: resolvedJudgeModel ?? evalSettings.judgeModel ?? t("judge.auto"),
                })}
          </span>
        </span>
        <Button
          size="sm"
          variant="ghost"
          className="h-6 shrink-0 gap-1 px-2"
          onClick={() => router.push("/settings?section=eval")}
        >
          <SettingsIcon className="size-3.5" />
          {t("judge.configure")}
        </Button>
      </div>

      {/* Scorer subset — grouped by dimension */}
      <div className="flex flex-col gap-1">
        <label className="flex items-center gap-2 text-sm">
          <Checkbox
            checked={collectOnly}
            onCheckedChange={(state) => setCollectOnly(state === true)}
          />
          {t("runConfig.collectOnly")}
        </label>
        {!collectOnly && (
          <>
            <span className="text-sm font-medium">
              {t("runConfig.scorers", { count: selectableScorerIds.length })}
            </span>
            <ScorerPicker
              value={selectableScorerIds}
              onChange={setScorerIds}
              judgeAvailable={!deterministicOnly}
            />
            {judgeCount > 0 && (
              <p className="text-xs">{t("runConfig.external", { count: judgeCount })}</p>
            )}
            {!selectableScorerIds.length && (
              <p role="alert" className="text-xs">
                {t("runConfig.none")}
              </p>
            )}
          </>
        )}
      </div>

      {deterministicOnly && (
        <p className="text-muted-foreground text-xs">{t("runConfig.deterministicOnly")}</p>
      )}

      {estimatedCost != null && (
        <p className={cn("text-xs", overBudget ? "text-destructive" : "text-muted-foreground")}>
          {t("cost.estimate", { cost: estimatedCost.toFixed(2) })}
          {overBudget && costWarnUsd != null
            ? ` — ${t("cost.overBudget", { budget: costWarnUsd.toFixed(2) })}`
            : ""}
        </p>
      )}
      {costUnavailable ? (
        <p className="text-xs text-muted-foreground">
          {t("lab.scoring.metrics.cost")}: <span>{t("lab.review.metricUnavailable")}</span>
        </p>
      ) : null}

      {/* The first click over budget confirms rather than launches, so it needs
          feedback of its own — a label change alone reads as a dead button. */}
      {overBudget && costAck && !running && !notice && (
        <p className="text-destructive text-xs" role="alert" data-testid="cost-confirm">
          {t("cost.confirm")}
        </p>
      )}

      {running && (
        <div className="flex items-center gap-2" data-testid="run-progress">
          <Progress
            className="min-w-0 flex-1"
            value={progress ? (progress.done / Math.max(1, progress.total)) * 100 : 0}
            aria-label={t("runConfig.progressLabel")}
          />
          <span className="text-muted-foreground text-xs tabular-nums">
            {progress
              ? t("runConfig.progress", {
                  done: progress.done,
                  total: progress.total,
                  passing: progress.passing,
                  ungraded: progress.ungraded,
                })
              : t("runConfig.starting")}
          </span>
          {/* Gated on `running`, not on `progress`: the first case can take
              minutes, and there used to be no way out during it. */}
          <Button
            size="sm"
            variant="outline"
            disabled={activeRun?.cancelling === true}
            onClick={cancelRun}
          >
            {t("runConfig.cancelRun")}
          </Button>
        </div>
      )}
      {typeof error === "string" && !notice && (
        <p className="text-destructive text-sm" role="alert">
          {t("runConfig.failed", { error })}
        </p>
      )}

      {/* The labels used to be inverted: "run anyway" appeared BEFORE the
          confirmation (where clicking only acknowledged) and reverted to plain
          "run" for the click that actually spent the money. The confirming
          click is the one that says "anyway". */}
      {/* An empty dataset used to run anyway and file a "pass@1 0%" run:
          a failure verdict on nothing. */}
      {cases.length === 0 && !running ? (
        <p className="text-muted-foreground text-xs" data-testid="run-config-no-cases">
          {t("runConfig.noCases")}
        </p>
      ) : null}
      <Button
        onClick={() => void handleRun()}
        disabled={
          running ||
          !!blocked ||
          cases.length === 0 ||
          (!collectOnly && !selectableScorerIds.length)
        }
        variant={overBudget && costAck ? "destructive" : "default"}
      >
        {running ? (
          <Loader2Icon className="size-4 animate-spin" />
        ) : (
          <PlayIcon className="size-4" />
        )}
        {running
          ? t("runConfig.running")
          : overBudget && costAck
            ? t("runConfig.runAnyway")
            : t("runConfig.run")}
      </Button>
    </div>
  )
}

function RefField({
  kind,
  value,
  options,
  onChange,
  label,
}: {
  kind: Exclude<TargetKind, "chat">
  value: string
  options: RunConfigOptions
  onChange: (v: string) => void
  label: string
}) {
  const list =
    kind === "team"
      ? (options.teams ?? [])
      : kind === "workflow"
        ? (options.workflows ?? [])
        : (options.twins ?? [])
  if (list.length > 0) {
    return (
      <NativeSelect
        aria-label={label}
        size="sm"
        value={value}
        onChange={(e) => onChange(e.target.value)}
      >
        <NativeSelectOption value="">—</NativeSelectOption>
        {list.map((o) => (
          <NativeSelectOption key={o.id} value={o.id}>
            {o.name}
          </NativeSelectOption>
        ))}
      </NativeSelect>
    )
  }
  return (
    <Input
      aria-label={label}
      placeholder={label}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      className="h-8 w-44"
    />
  )
}
