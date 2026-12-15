"use client"

import { useState, useEffect, type FormEvent } from "react"
import { useTranslations } from "next-intl"
import { useLiveQuery } from "dexie-react-hooks"
import { ActivityIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import {
  Dialog,
  DialogTrigger,
  DialogHeader,
  DialogContent,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import {
  DEFAULT_ONLINE_EVAL_ESCALATION,
  ONLINE_EVAL_POLICY_SCHEMA,
  builtInEvaluatorVersionId,
  sampleFraction,
} from "@cognia/eval-core"
import { refreshOnlineEvalPolicyCache } from "@/lib/ai/eval/online/policy-cache"
import {
  listOnlinePolicies,
  putOnlinePolicy,
  readBudget,
  recordNegativeOnlineFeedback,
  onlineQueueSnapshot,
  listObservationsForTrace,
  listRecentObservations,
} from "@/lib/db/eval-online"
import type { EvalOnlinePolicyRow } from "@/lib/db/eval-online-types"
import { addCase, listDatasets } from "@/lib/db/eval-datasets"
import { queryByTrace } from "@/lib/db/agent-traces"
import { defaultPromptLoader, resolveTracePrompt } from "@/lib/ai/eval/trace-prompt"

export function OnlineEvalPanel() {
  const t = useTranslations("evalOnline")
  return (
    <div className="flex shrink-0 justify-end border-b px-3 py-1">
      <Dialog>
        <DialogTrigger asChild>
          <Button variant="ghost" size="sm">
            <ActivityIcon />
            {t("title")}
          </Button>
        </DialogTrigger>
        <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-3xl">
          <DialogHeader>
            <DialogTitle>{t("title")}</DialogTitle>
            <DialogDescription>{t("summary")}</DialogDescription>
          </DialogHeader>
          <OnlineWorkspace />
        </DialogContent>
      </Dialog>
    </div>
  )
}

function OnlineWorkspace() {
  const t = useTranslations("evalOnline")
  const [time, setTime] = useState(() => Date.now())
  useEffect(() => {
    const id = setInterval(() => setTime(Date.now()), 15000)
    return () => clearInterval(id)
  }, [])
  const policies = useLiveQuery(
    async () =>
      Promise.all(
        (await listOnlinePolicies()).map(async (policy) => ({
          policy,
          budget: await readBudget(policy.id),
        }))
      ),
    [time],
    []
  )
  const queue = useLiveQuery(async () => {
    const [{ getOnlineEvalThroughput }, snapshot] = await Promise.all([
      import("@/lib/ai/eval/online/scheduler"),
      onlineQueueSnapshot(),
    ])
    return { ...snapshot, throughput: getOnlineEvalThroughput() }
  }, [time])
  const recent = useLiveQuery(() => listRecentObservations("online", 0, 50), [], [])
  const [traceId, setTraceId] = useState("")
  const [edit, setEdit] = useState<EvalOnlinePolicyRow>()
  const [message, setMessage] = useState("")
  const [saving, setSaving] = useState(false)
  async function persist(policy: EvalOnlinePolicyRow) {
    setSaving(true)
    try {
      await putOnlinePolicy(policy)
      await refreshOnlineEvalPolicyCache()
      setMessage(t("saved"))
      setEdit(undefined)
    } catch {
      setMessage(t("saveError"))
    } finally {
      setSaving(false)
    }
  }
  const ids = new Set([
    ...(queue?.rows.map((row) => row.traceId) ?? []),
    ...recent.map((row) => row.scope.traceId),
  ])
  const selected = traceId.trim()
  return (
    <div className="grid min-w-0 gap-4 text-sm">
      {policies.map(({ policy: p, budget: b }) => (
        <div key={p.id} className="flex flex-wrap items-center gap-2 rounded-md border p-3">
          <div className="min-w-0 flex-1 break-all">
            <strong>{p.name}</strong>
            <div className="text-xs text-muted-foreground">{p.versionId}</div>
            <p>
              {t("ledger", {
                spent: b.spentUsd.toFixed(6),
                held: b.reservedUsd.toFixed(6),
                started: b.dispatchedCount ?? 0,
                judged: b.judgedCount,
              })}
            </p>
          </div>
          <Button size="sm" variant="outline" disabled={saving} onClick={() => setEdit(p)}>
            {t("edit")}
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={saving}
            onClick={() => void persist({ ...p, enabled: !p.enabled, updatedAt: Date.now() })}
          >
            {p.enabled ? t("pause") : t("resume")}
          </Button>
        </div>
      ))}
      <PolicyForm
        key={edit?.versionId ?? policies.length}
        initial={edit}
        onSave={persist}
        busy={saving}
        onCancel={() => setEdit(undefined)}
      />
      {message && <p role="status">{message}</p>}
      <h3 className="font-semibold">{t("history")}</h3>
      {queue && (
        <p className="text-muted-foreground">
          {t("queue", {
            queued: queue.queued,
            running: queue.running,
            seconds: Math.floor(queue.oldestMs / 1000),
            arrivals: queue.arrivals,
          })}
        </p>
      )}
      {queue && (
        <p className="text-muted-foreground">
          {t("throughput", {
            ...queue.throughput,
            waitSeconds: Math.floor(queue.throughput.maxQueueWaitMs / 1000),
            net: queue.arrivals - queue.throughput.completed,
          })}
        </p>
      )}
      <div className="grid max-h-40 gap-1 overflow-y-auto">
        {[...ids].map((id) => {
          if (!id) return null
          const rows = queue?.rows.filter((row) => row.traceId === id) ?? []
          return (
            <div key={id} className="rounded-md border p-2">
              <button
                className="break-all text-left font-mono underline"
                onClick={() => setTraceId(id)}
              >
                {id}
              </button>
              {rows.map((row) => (
                <p key={row.id} className="break-all text-xs text-muted-foreground">
                  {row.policyVersionId} · {row.state} ·{" "}
                  {row.skipReason ?? row.judgeDecision ?? row.error} ·{" "}
                  {t("tries", { count: row.attempts })} {row.needsReview && t("review")}
                  {row.judgeCostUsd !== undefined && (
                    <span> · {t("judgeCost", { cost: row.judgeCostUsd.toFixed(6) })}</span>
                  )}
                </p>
              ))}
            </div>
          )
        })}
      </div>
      <Input
        aria-label={t("traceId")}
        placeholder={t("traceId")}
        value={traceId}
        onChange={(e) => setTraceId(e.target.value)}
      />
      {selected && <TraceReview key={selected} traceId={selected} />}
    </div>
  )
}

function PolicyForm({
  initial,
  onSave,
  busy,
  onCancel,
}: {
  initial?: EvalOnlinePolicyRow
  onSave: (policy: EvalOnlinePolicyRow) => Promise<void>
  busy: boolean
  onCancel: () => void
}) {
  const t = useTranslations("evalOnline")
  const [judge, setJudge] = useState(Boolean(initial?.judge))
  const [rate, setRate] = useState(initial?.sampling.judgeRate ?? 0.05)
  const [trace, setTrace] = useState("")
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const data = new FormData(e.currentTarget)
    const field = (name: string) => String(data.get(name) ?? "").trim()
    const now = Date.now()
    const id = initial?.id ?? crypto.randomUUID()
    const versionId = crypto.randomUUID()
    const workspaceId = field("workspace")
    const tags = field("tags")
      .split(",")
      .map((v) => v.trim())
      .filter(Boolean)
    const providerId = field("providerId")
    const modelId = field("modelId")
    void onSave({
      schema: ONLINE_EVAL_POLICY_SCHEMA,
      id,
      versionId,
      name: field("name"),
      enabled: true,
      enabledFlag: 1,
      workspaceId,
      createdAt: initial?.createdAt ?? now,
      updatedAt: now,
      shadow: false,
      selector: { ...initial?.selector, workspaceId: workspaceId || undefined, tags },
      deterministicEvaluatorVersionIds: ["tool-redundancy", "cost"].map(builtInEvaluatorVersionId),
      judgeEvaluatorVersionIds: judge ? ["rubric@" + versionId] : [],
      ...(judge
        ? {
            judge: {
              providerId,
              modelId,
              rubric: field("rubric"),
              inputPerMillion: Number(field("inputPerMillion")),
              outputPerMillion: Number(field("outputPerMillion")),
            },
          }
        : {}),
      sampling: { judgeRate: rate, judgeDailyMax: Number(field("limit")) },
      budget: { dailyUsdCap: Number(field("cap")) },
      escalation: {
        ...(initial?.escalation ?? DEFAULT_ONLINE_EVAL_ESCALATION),
        onNegativeFeedback: data.has("negativeReview"),
      },
    })
  }
  return (
    <form className="grid gap-3 rounded-md border p-3" onSubmit={submit}>
      <h3 className="font-semibold">{initial ? t("edit") : t("new")}</h3>
      <label>
        {t("name")}
        <Input required name="name" defaultValue={initial?.name} />
      </label>
      <div className="grid gap-2 sm:grid-cols-2">
        <label>
          {t("workspace")}
          <Input name="workspace" defaultValue={initial?.selector.workspaceId} />
        </label>
        <label>
          {t("tags")}
          <Input name="tags" defaultValue={initial?.selector.tags?.join(", ")} />
        </label>
      </div>
      <p className="text-xs text-muted-foreground">{t("scope")}</p>
      <label className="flex items-center gap-2">
        <input
          type="checkbox"
          name="negativeReview"
          defaultChecked={
            initial?.escalation.onNegativeFeedback ??
            DEFAULT_ONLINE_EVAL_ESCALATION.onNegativeFeedback
          }
        />
        {t("negativeReview")}
      </label>
      <label className="flex items-center gap-2">
        <input type="checkbox" checked={judge} onChange={(e) => setJudge(e.target.checked)} />
        {t("judge")}
      </label>
      {judge && (
        <>
          <p className="text-xs text-muted-foreground">{t("consent")}</p>
          <div className="grid gap-2 sm:grid-cols-2">
            {(["providerId", "modelId"] as const).map((name) => (
              <label key={name}>
                {t(name)}
                <Input required name={name} defaultValue={initial?.judge?.[name]} />
              </label>
            ))}
            {(["inputPerMillion", "outputPerMillion"] as const).map((name) => (
              <label key={name}>
                {t(name)}
                <Input
                  required
                  name={name}
                  type="number"
                  step="any"
                  min="0.000001"
                  defaultValue={initial?.judge?.[name]}
                />
              </label>
            ))}
            <label>
              {t("cap")}
              <Input
                required
                name="cap"
                type="number"
                step="any"
                min="0.000001"
                defaultValue={initial?.budget.dailyUsdCap || undefined}
              />
            </label>
            <label>
              {t("limit")}
              <Input
                required
                name="limit"
                type="number"
                min="1"
                defaultValue={initial?.sampling.judgeDailyMax || 10}
              />
            </label>
            <label>
              {t("rate")}
              <Input
                required
                type="number"
                min="0"
                max="1"
                step="any"
                value={rate}
                onChange={(e) => setRate(Number(e.target.value))}
              />
            </label>
            <label>
              {t("preview")}
              <Input value={trace} onChange={(e) => setTrace(e.target.value)} />
            </label>
          </div>
          {trace.trim() && (
            <p>{sampleFraction(trace.trim()) < rate ? t("selected") : t("outside")}</p>
          )}
          <label>
            {t("rubric")}
            <Textarea required name="rubric" defaultValue={initial?.judge?.rubric} />
          </label>
        </>
      )}
      <div className="flex gap-2">
        <Button size="sm" type="submit" disabled={busy}>
          {t("save")}
        </Button>
        {initial && (
          <Button size="sm" type="button" variant="ghost" onClick={onCancel}>
            {t("cancel")}
          </Button>
        )}
      </div>
    </form>
  )
}

function TraceReview({ traceId }: { traceId: string }) {
  const t = useTranslations("evalOnline")
  const data = useLiveQuery(async () => {
    const [observations, spans, datasets] = await Promise.all([
      listObservationsForTrace(traceId),
      queryByTrace(traceId),
      listDatasets(),
    ])
    const root = spans.find((span) => !span.parentSpanId)
    const prompt = root
      ? ((await resolveTracePrompt(root, defaultPromptLoader())) ?? root.inputPreview)
      : undefined
    return { observations, prompt, datasets }
  }, [traceId])
  const [dataset, setDataset] = useState("")
  const [requirement, setRequirement] = useState("")
  const [saved, setSaved] = useState(false)
  const [feedback, setFeedback] = useState("")
  const [error, setError] = useState(false)
  const [busy, setBusy] = useState(false)
  if (!data) return null
  const target = dataset || data.datasets[0]?.id
  async function confirm(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (!target) return
    const prompt = String(new FormData(e.currentTarget).get("prompt")).trim()
    if (!prompt || !requirement.trim()) return
    setBusy(true)
    try {
      await addCase(target, {
        input: prompt,
        source: "real-trace",
        sourceTraceId: traceId,
        reference: { expectedContains: [requirement.trim()] },
        split: "test",
      })
      setSaved(true)
      setError(false)
    } catch {
      setError(true)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="grid min-w-0 gap-2">
      {error && <p role="alert">{t("saveError")}</p>}
      {feedback ? (
        <p role="status">{feedback}</p>
      ) : (
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={async () => {
            setBusy(true)
            try {
              const flagged = await recordNegativeOnlineFeedback(traceId)
              setError(false)
              setFeedback(flagged ? t("feedbackSaved") : t("feedbackUnavailable"))
            } catch {
              setError(true)
            } finally {
              setBusy(false)
            }
          }}
        >
          {t("negativeFeedback")}
        </Button>
      )}
      {data.observations.map((o) => (
        <div key={o.id} className="break-words rounded-md border p-2">
          <strong>{o.score.scorerId}</strong> · {o.score.status}{" "}
          {o.score.status === "scored" ? (o.score.passed ? t("passed") : t("failed")) : null}
          {o.policySnapshot && (
            <p className="text-xs text-muted-foreground">
              {o.policySnapshot.name} · {o.policySnapshot.versionId}
            </p>
          )}
          {o.policySnapshot?.judge && (
            <div className="text-xs">
              <p>
                {o.policySnapshot.judge.providerId} · {o.policySnapshot.judge.modelId}
              </p>
              <p className="whitespace-pre-wrap">{o.policySnapshot.judge.rubric}</p>
            </div>
          )}
          <p>{o.score.reasoning ?? o.score.error}</p>
          {o.score.metadata && (
            <p className="break-all font-mono text-xs">{JSON.stringify(o.score.metadata)}</p>
          )}
        </div>
      ))}
      {!data.observations.length ? (
        <p>{t("noScores")}</p>
      ) : !target ? (
        <p>{t("datasetFirst")}</p>
      ) : saved ? (
        <p role="status">{t("savedCase")}</p>
      ) : (
        <form onSubmit={confirm} className="grid gap-2">
          <label>
            {t("dataset")}
            <NativeSelect value={target} onChange={(e) => setDataset(e.target.value)}>
              {data.datasets.map((d) => (
                <NativeSelectOption key={d.id} value={d.id}>
                  {d.name}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </label>
          <label>
            {t("prompt")}
            <Textarea required name="prompt" defaultValue={data.prompt} />
          </label>
          <label>
            {t("requirement")}
            <Input required value={requirement} onChange={(e) => setRequirement(e.target.value)} />
          </label>
          <Button size="sm" type="submit" disabled={busy}>
            {t("confirm")}
          </Button>
        </form>
      )}
    </div>
  )
}
