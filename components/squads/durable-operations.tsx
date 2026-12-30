"use client"

import { useState } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import { useTranslations } from "next-intl"

import { getProjectEnvironmentVersion } from "@/lib/db/project-environments"
import { GitMergeIcon, GitPullRequestArrowIcon, HandIcon, SendIcon } from "lucide-react"
import { toast } from "sonner"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { RunRetrospectiveView } from "@/components/context-workbench/run-retrospective-view"
import { Input } from "@/components/ui/input"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { Textarea } from "@/components/ui/textarea"
import { useFleetSnapshot } from "@/hooks/fleet/use-fleet-snapshot"
import { useNowTicker } from "@/hooks/fleet/use-now-ticker"
import { deriveSquadChildStop, summarizeSquadStop } from "@/lib/squads/squad/squad-stop-status"
import { retrySquadChild, type SquadRetryRefusal } from "@/lib/squads/durable/retry-squad-child"
import { getDb } from "@/lib/db/schema"
import { createDecisionLedger } from "@cognia/agent-orchestration/decision-ledger"
import { retryHostFor } from "@cognia/agent-orchestration/replay"
import { isTerminalTeamStatus } from "@cognia/agent-orchestration/rules"
import { getDurableTeamCoordinator } from "@/lib/squads/durable/durable-runtime"
import {
  approveAndMergeGithubStack,
  approveAndPublishGithubStack,
  STACK_PUBLISH_HELD_REASON,
  STACK_PUBLISH_REFUSED_REASON,
} from "@/lib/squads/delivery/github-delivery-adapter"
import { DeliveryReviewStaleError, reviewedLayerOf } from "@/lib/squads/delivery/delivery-graph"
import { createLocalTauriExecutionEnvironment } from "@/lib/ai/agent/execution/local-tauri-environment"
import { getRunRetrospectiveBundle } from "@/lib/db/run-retrospectives"
import { generateConfiguredRunRetrospective } from "@/lib/execution/run-retrospective"
import {
  approveRunLearningProposal,
  rejectRunLearningProposal,
  retryRunLearningProposal,
} from "@/lib/execution/run-learning-materializer"
import type { AgentTeam } from "@cognia/plugin-contract/types/agent/agent-team"
import type { RunRetrospectiveBundle } from "@/types/execution/retrospective"

export interface DurableOperationsProps {
  team: AgentTeam
  /**
   * The run to operate on.
   *
   * Omit it and the panel falls back to the Squad's most recent run, which is
   * what its original host meant: a workspace showing one Squad has exactly one
   * "current" run. A run cockpit does not. Dropped into `/agent-runs?run=<id>`
   * without this, the panel answered about a DIFFERENT run than the one the
   * reader clicked, the same shape of defect `ConsensusPanel` had before it
   * took a `teamId`.
   */
  runId?: string
  onOpenEditor: () => void
  onOpenTerminal: (workspacePath?: string) => void
  onOpenBrowser: () => void
}

/** What a child waits for a person to decide. */
const RECOVERY_WAITS = ["recovery_required", "stop_unconfirmed", "pause_unconfirmed"]
/** A child that waits for a worker. A person can retry it, or send it to another one. */
const WORKER_WAITS: readonly string[] = [
  "pinned_host_offline",
  "no_compatible_capacity",
  "worker_draining",
] satisfies SquadRetryRefusal[]

/** A waiting child records a code; one this catalogue does not know is shown as is. */
function waitingReasonLabel(
  t: ReturnType<typeof useTranslations<"agentTeamsWorkspace.operations">>,
  code: string
): string {
  const key = `children.waitingReasons.${code}`
  return t.has(key as never) ? t(key as never) : code
}

export function DurableOperations({
  team,
  runId,
  onOpenEditor,
  onOpenTerminal,
  onOpenBrowser,
}: DurableOperationsProps) {
  const t = useTranslations("agentTeamsWorkspace.operations")
  const now = useNowTicker()
  const [steering, setSteering] = useState<Record<string, string>>({})
  const [manualCommands, setManualCommands] = useState<Record<string, string>>({})
  const [manualDiffs, setManualDiffs] = useState<Record<string, string>>({})
  const [retryHosts, setRetryHosts] = useState<Record<string, string>>({})
  const [retrying, setRetrying] = useState(false)
  const [generatingRetrospective, setGeneratingRetrospective] = useState(false)
  const [busyProposalId, setBusyProposalId] = useState<string | null>(null)
  const { snapshot: fleetSnapshot } = useFleetSnapshot()
  const data = useLiveQuery(
    async () => {
      const db = getDb()
      let run
      if (runId) {
        const named = await db.agentTeamRuns.get(runId)
        // A run id that belongs to a different Squad is a caller error, not a
        // reason to silently show this Squad's newest run instead.
        run = named && named.teamId === team.id ? named : undefined
      } else {
        const runs = await db.agentTeamRuns
          .where("teamId")
          .equals(team.id)
          .reverse()
          .sortBy("updatedAt")
        run = runs[0]
      }
      if (!run) return null
      const [children, decisions, evidence, graph, retrospectiveRows] = await Promise.all([
        db.agentTeamChildRuns.where("runId").equals(run.id).toArray(),
        db.agentTeamDecisions.where("runId").equals(run.id).toArray(),
        db.agentTeamEvidence.where("runId").equals(run.id).toArray(),
        db.agentTeamDeliveryGraphs.where("runId").equals(run.id).first(),
        db.runRetrospectives.where("runId").equals(run.id).toArray(),
      ])
      const deliveryNodes = graph
        ? await db.agentTeamDeliveryNodes.where("graphId").equals(graph.id).sortBy("order")
        : []
      const environment = team.config.environmentRef
        ? await getProjectEnvironmentVersion(team.config.environmentRef.versionId)
        : undefined
      const retrospectives = (
        await Promise.all(
          retrospectiveRows
            .sort((a, b) => b.analysisVersion - a.analysisVersion)
            .map((row) => getRunRetrospectiveBundle(row.id))
        )
      ).filter((bundle): bundle is RunRetrospectiveBundle => Boolean(bundle))
      return {
        run,
        children,
        decisions,
        evidence,
        graph,
        deliveryNodes,
        retrospectives,
        environment,
      }
    },
    [team.id, runId, team.config.environmentRef?.versionId],
    null
  )

  const invoke = async (operation: () => Promise<unknown>, success: string) => {
    try {
      await operation()
      toast.success(success)
    } catch (error) {
      if (error instanceof DeliveryReviewStaleError) toast.error(t("delivery.changedSinceReview"))
      else toast.error(error instanceof Error ? error.message : String(error))
    }
  }

  const retryChild = async (childRunId: string, hostRef?: string) => {
    setRetrying(true)
    try {
      const outcome = await retrySquadChild(childRunId, hostRef)
      if (outcome.started) toast.success(t("children.retryStarted"))
      else {
        const message = t(`children.retryNotStarted.${outcome.reason}`)
        const stillQueued =
          outcome.reason === "not_started_yet" || WORKER_WAITS.includes(outcome.reason)
        if (stillQueued) toast.info(message)
        else toast.error(message)
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    } finally {
      setRetrying(false)
    }
  }

  const proposalAction = async (proposalId: string, action: "approve" | "reject" | "retry") => {
    setBusyProposalId(proposalId)
    try {
      if (action === "approve") await approveRunLearningProposal(proposalId)
      else if (action === "retry") await retryRunLearningProposal(proposalId)
      else await rejectRunLearningProposal(proposalId)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    } finally {
      setBusyProposalId(null)
    }
  }

  if (!data) return <Card className="p-6 text-sm text-muted-foreground">{t("empty")}</Card>

  const runStop = summarizeSquadStop(data.run, data.children, now)

  // A stack publish the outbound policy held or a person refused (ADR-0239
  // phase 2) waits on its draft graph for a person's "approve and publish".
  const publishHeld =
    data.graph?.status === "draft" &&
    data.run.status === "needs_input" &&
    (data.run.recoveryReason === STACK_PUBLISH_HELD_REASON ||
      data.run.recoveryReason === STACK_PUBLISH_REFUSED_REASON)

  const environmentCheck = data.environment
    ? createLocalTauriExecutionEnvironment().preflight(data.environment)
    : { ok: false, missing: ["environment_version"] }

  return (
    <div className="space-y-4" data-testid="durable-operations">
      <Card className="space-y-3 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="font-semibold">{t("run.title")}</h3>
            <p className="text-xs text-muted-foreground">{data.run.id}</p>
          </div>
          <Badge variant="outline">
            {runStop.state !== "none" ? t(`stop.${runStop.state}`) : t(`status.${data.run.status}`)}
          </Badge>
        </div>
        {runStop.state !== "none" ? (
          <div role="status" aria-label={t("run.stopSummary")} className="text-sm">
            {t(`stop.${runStop.state}`)}
            {runStop.state === "stopped" &&
              runStop.proofKinds.map((kind) => (
                <span key={kind}> · {t(`stop.proof.${kind}`)}</span>
              ))}
            {runStop.controlLost ? <p>{t("stop.controlLost")}</p> : null}
          </div>
        ) : null}
        <div className="grid gap-2 text-sm sm:grid-cols-3">
          <span>{t("run.decisionVersion", { value: data.run.decisionVersion })}</span>
          <span>
            {t(data.run.resourceUsage?.unmeteredTurns ? "run.tokensAtLeast" : "run.tokens", {
              value: data.run.resourceUsage?.totalTokens ?? 0,
            })}
          </span>
          <span>{t("run.children", { value: data.children.length })}</span>
        </div>
      </Card>

      <Card className="space-y-3 p-4">
        <h3 className="font-semibold">{t("environment.title")}</h3>
        <p className="text-sm text-muted-foreground">
          {data.environment
            ? t("environment.version", {
                name: data.environment.name,
                version: data.environment.version,
              })
            : t("environment.missing")}
        </p>
        <Badge variant={environmentCheck.ok ? "secondary" : "destructive"}>
          {environmentCheck.ok
            ? t("environment.ready")
            : t("environment.blocked", { capabilities: environmentCheck.missing.join(", ") })}
        </Badge>
      </Card>

      <Card className="space-y-3 p-4">
        <h3 className="font-semibold">{t("decisions.title")}</h3>
        {data.decisions.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t("decisions.empty")}</p>
        ) : (
          data.decisions.map((decision) => (
            <div key={decision.id} className="rounded-md border p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium">{decision.title}</span>
                <Badge variant="outline">{t(`decisionStatus.${decision.status}`)}</Badge>
              </div>
              <p className="mt-1 text-sm text-muted-foreground">{decision.detail}</p>
              {decision.status === "proposed" && team.leadId ? (
                <div className="mt-2 flex gap-2">
                  <Button
                    size="sm"
                    onClick={() =>
                      void invoke(
                        () =>
                          createDecisionLedger({
                            store: getDurableTeamCoordinator().store,
                            runId: data.run.id,
                            leadId: team.leadId!,
                          }).accept(decision.id, team.leadId!),
                        t("decisions.accepted")
                      )
                    }
                  >
                    {t("decisions.accept")}
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() =>
                      void invoke(
                        () =>
                          createDecisionLedger({
                            store: getDurableTeamCoordinator().store,
                            runId: data.run.id,
                            leadId: team.leadId!,
                          }).reject(decision.id, team.leadId!),
                        t("decisions.rejected")
                      )
                    }
                  >
                    {t("decisions.reject")}
                  </Button>
                </div>
              ) : null}
            </div>
          ))
        )}
      </Card>

      <Card className="space-y-3 p-4">
        <h3 className="font-semibold">{t("children.title")}</h3>
        {data.children.map((child) => {
          const stop = deriveSquadChildStop(child, now)
          const waitingReason = child.waitingReason ?? ""
          const waitsForWorker = WORKER_WAITS.includes(waitingReason)
          // A queued child that never reached an executor has nothing to prove stopped.
          const retryBlocked = !stop.proof && !(child.status === "queued" && !child.dispatchEpoch)
          const retryDisabled = retryBlocked || retrying
          return (
            <div key={child.id} className="space-y-2 rounded-md border p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-mono text-xs">{child.id}</span>
                <Badge variant="outline">
                  {stop.controlLost
                    ? t("stop.controlLost")
                    : stop.state !== "none"
                      ? t(`stop.${stop.state}`)
                      : t(`status.${child.status}`)}
                </Badge>
              </div>
              {stop.state !== "none" ? (
                <p className="text-xs">
                  {t(`stop.${stop.state}`)} ·{" "}
                  {stop.proof ? t(`stop.proof.${stop.proof.kind}`) : t("stop.noProof")}
                </p>
              ) : null}
              <p className="text-xs text-muted-foreground">
                {child.repositoryId} · {child.workspacePath ?? t("children.noWorkspace")}
              </p>
              <div className="grid gap-1 text-xs text-muted-foreground sm:grid-cols-2">
                <span>{t("children.attempt", { value: child.attempt ?? 0 })}</span>
                <span>
                  {t("children.attemptStatus", {
                    value: stop.controlLost ? t("stop.controlLost") : t(`status.${child.status}`),
                  })}
                </span>
                <span>{t("children.epoch", { value: child.dispatchEpoch ?? 0 })}</span>
                <span>
                  {t("children.host", { value: child.hostRef ?? t("children.localHost") })}
                </span>
                <span>
                  {t("children.remoteSession", {
                    value: child.remoteSessionId ?? t("children.noRemoteSession"),
                  })}
                </span>
                <span>
                  {t("children.lease", {
                    value: child.dispatchLeaseId
                      ? (child.dispatchLeaseExpiresAt ?? 0) > now
                        ? t("children.leaseFresh")
                        : t("children.leaseExpired")
                      : t("children.noLease"),
                  })}
                </span>
                {child.waitingReason ? (
                  <span>
                    {t("children.waitingReason", {
                      value: waitingReasonLabel(t, child.waitingReason),
                    })}
                  </span>
                ) : null}
              </div>
              {waitsForWorker || RECOVERY_WAITS.includes(waitingReason) ? (
                <div className="space-y-2 rounded-md border border-destructive/30 bg-destructive/5 p-3">
                  <p className="text-sm font-medium">
                    {t(waitsForWorker ? "children.workerRequired" : "children.recoveryRequired")}
                  </p>
                  {retryBlocked ? (
                    <p id={`${child.id}-retry-blocked`} className="text-xs">
                      {t("stop.retryBlocked")}
                    </p>
                  ) : null}
                  <div className="flex flex-wrap gap-2">
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={retryDisabled}
                      aria-describedby={retryBlocked ? `${child.id}-retry-blocked` : undefined}
                      onClick={() => void retryChild(child.id)}
                    >
                      {t("children.retrySameHost")}
                    </Button>
                    <NativeSelect
                      size="sm"
                      aria-label={t("children.retryHostLabel")}
                      disabled={retryDisabled}
                      aria-describedby={retryBlocked ? `${child.id}-retry-blocked` : undefined}
                      value={retryHosts[child.id] ?? ""}
                      onChange={(event) =>
                        setRetryHosts((current) => ({
                          ...current,
                          [child.id]: event.target.value,
                        }))
                      }
                    >
                      <NativeSelectOption value="">{t("children.selectHost")}</NativeSelectOption>
                      {(fleetSnapshot.hosts ?? [])
                        .filter((host) => host.online && host.hostRef !== retryHostFor(child))
                        .map((host) => (
                          <NativeSelectOption key={host.hostRef} value={host.hostRef}>
                            {host.hostRef}
                          </NativeSelectOption>
                        ))}
                    </NativeSelect>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={retryDisabled || !retryHosts[child.id]}
                      aria-describedby={retryBlocked ? `${child.id}-retry-blocked` : undefined}
                      onClick={() => void retryChild(child.id, retryHosts[child.id])}
                    >
                      {t("children.retrySelectedHost")}
                    </Button>
                    <Button
                      size="sm"
                      variant="destructive"
                      onClick={() =>
                        void invoke(
                          () => getDurableTeamCoordinator().terminateChild(child.id),
                          t("children.cancelled")
                        )
                      }
                    >
                      {t("children.cancel")}
                    </Button>
                  </div>
                </div>
              ) : null}
              {!isTerminalTeamStatus(child.status) ? (
                <div className="flex gap-2">
                  <Input
                    value={steering[child.id] ?? ""}
                    onChange={(event) =>
                      setSteering((value) => ({ ...value, [child.id]: event.target.value }))
                    }
                    placeholder={t("children.steerPlaceholder")}
                  />
                  <Button
                    size="icon"
                    aria-label={t("children.steer")}
                    disabled={!steering[child.id]?.trim()}
                    onClick={() =>
                      void (async () => {
                        try {
                          const receipt = await getDurableTeamCoordinator().steer(
                            child.id,
                            steering[child.id]!
                          )
                          setSteering((value) => ({ ...value, [child.id]: "" }))
                          toast.success(
                            receipt.status === "delivered"
                              ? t("children.steeredDelivered")
                              : t("children.steeredQueued")
                          )
                        } catch (error) {
                          toast.error(error instanceof Error ? error.message : String(error))
                        }
                      })()
                    }
                  >
                    <SendIcon className="size-4" />
                  </Button>
                </div>
              ) : null}
              <div className="grid gap-2 sm:grid-cols-2">
                <Textarea
                  value={manualCommands[child.id] ?? ""}
                  onChange={(event) =>
                    setManualCommands((value) => ({ ...value, [child.id]: event.target.value }))
                  }
                  placeholder={t("children.commandsPlaceholder")}
                />
                <Textarea
                  value={manualDiffs[child.id] ?? ""}
                  onChange={(event) =>
                    setManualDiffs((value) => ({ ...value, [child.id]: event.target.value }))
                  }
                  placeholder={t("children.diffPlaceholder")}
                />
              </div>
              <div className="flex flex-wrap gap-2">
                <Button size="sm" variant="outline" onClick={onOpenEditor}>
                  {t("children.openEditor")}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => onOpenTerminal(child.workspacePath)}
                >
                  {t("children.openTerminal")}
                </Button>
                <Button size="sm" variant="outline" onClick={onOpenBrowser}>
                  {t("children.openBrowser")}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    void invoke(
                      () => getDurableTeamCoordinator().beginTakeover(child.id),
                      t("children.takeoverStarted")
                    )
                  }
                >
                  <HandIcon className="mr-1 size-3.5" />
                  {t("children.takeover")}
                </Button>
                <Button
                  size="sm"
                  onClick={() =>
                    void invoke(
                      () =>
                        getDurableTeamCoordinator().completeTakeover({
                          childRunId: child.id,
                          commands: (manualCommands[child.id] ?? "").split("\n").filter(Boolean),
                          diffContent: manualDiffs[child.id] || undefined,
                        }),
                      t("children.takeoverCompleted")
                    )
                  }
                >
                  {t("children.resume")}
                </Button>
              </div>
            </div>
          )
        })}
      </Card>

      <Card className="space-y-3 p-4">
        <h3 className="font-semibold">{t("evidence.title")}</h3>
        {data.evidence.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t("evidence.empty")}</p>
        ) : (
          <div className="grid gap-2 sm:grid-cols-2">
            {data.evidence.map((item) => (
              <div key={item.id} className="rounded-md border p-3">
                <Badge variant="outline">{item.kind}</Badge>
                <p className="mt-1 text-sm">{item.title}</p>
                {item.contentHash ? (
                  <p className="truncate font-mono text-[10px] text-muted-foreground">
                    {item.contentHash}
                  </p>
                ) : null}
              </div>
            ))}
          </div>
        )}
      </Card>

      <Card className="space-y-3 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="font-semibold">{t("delivery.title")}</h3>
          {publishHeld ? (
            <Button
              size="sm"
              onClick={() =>
                void invoke(
                  () => approveAndPublishGithubStack(team, data.run.id),
                  t("delivery.published")
                )
              }
            >
              <GitPullRequestArrowIcon className="mr-1 size-3.5" />
              {t("delivery.approvePublish")}
            </Button>
          ) : null}
          {data.graph?.status === "awaiting_approval" || data.graph?.status === "running" ? (
            <Button
              size="sm"
              onClick={() =>
                void invoke(
                  () =>
                    approveAndMergeGithubStack(
                      team,
                      data.graph!.id,
                      data.deliveryNodes.map(reviewedLayerOf)
                    ),
                  t("delivery.merged")
                )
              }
            >
              <GitMergeIcon className="mr-1 size-3.5" />
              {t("delivery.approveMerge")}
            </Button>
          ) : null}
        </div>
        {publishHeld ? (
          <p className="text-sm text-muted-foreground" data-testid="delivery-publish-held">
            {data.run.recoveryReason === STACK_PUBLISH_REFUSED_REASON
              ? t("delivery.publishRefused")
              : t("delivery.publishHeld")}
          </p>
        ) : null}
        {data.deliveryNodes.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t("delivery.empty")}</p>
        ) : (
          data.deliveryNodes.map((node) => (
            <div
              key={node.id}
              className="flex items-center justify-between rounded-md border p-3 text-sm"
            >
              <div className="min-w-0">
                <p className="truncate">
                  {node.repositoryId} · {node.title}
                </p>
                {/* What an approval binds to: this pull request at this commit. */}
                {node.pullRequestNumber && node.headSha ? (
                  <p
                    className="truncate text-xs text-muted-foreground"
                    data-testid={`delivery-revision-${node.id}`}
                  >
                    {node.pullRequestUrl ? (
                      <a
                        className="underline underline-offset-2"
                        href={node.pullRequestUrl}
                        target="_blank"
                        rel="noreferrer"
                      >
                        #{node.pullRequestNumber}
                      </a>
                    ) : (
                      <>#{node.pullRequestNumber}</>
                    )}{" "}
                    <span className="font-mono">
                      {node.headSha.slice(0, 7)} → {node.baseBranch}
                    </span>
                  </p>
                ) : null}
              </div>
              <Badge variant="outline">{t(`deliveryNodeStatus.${node.status}`)}</Badge>
            </div>
          ))
        )}
      </Card>

      <Card className="overflow-hidden">
        <RunRetrospectiveView
          bundles={data.retrospectives}
          canGenerate={
            ["completed", "failed", "cancelled"].includes(data.run.status) &&
            data.retrospectives.length === 0 &&
            !generatingRetrospective
          }
          busyProposalId={busyProposalId}
          onGenerate={() => {
            setGeneratingRetrospective(true)
            void generateConfiguredRunRetrospective(data.run.id, {
              adapterContext: {
                summary: `Agent Team ${team.id}`,
                resourceRefs: [
                  { namespace: "cognia", type: "agent-team", id: team.id },
                  ...(team.config.environmentRef
                    ? [
                        {
                          namespace: "cognia",
                          type: "project-environment-version",
                          id: team.config.environmentRef.versionId,
                        },
                      ]
                    : []),
                ],
              },
              defaultTargetIds: {
                "team-config": team.id,
                ...(team.config.environmentRef
                  ? { "project-environment": team.config.environmentRef.versionId }
                  : {}),
              },
            })
              .catch((error) => toast.error(error instanceof Error ? error.message : String(error)))
              .finally(() => setGeneratingRetrospective(false))
          }}
          onApprove={(id) => void proposalAction(id, "approve")}
          onReject={(id) => void proposalAction(id, "reject")}
          onRetry={(id) => void proposalAction(id, "retry")}
        />
      </Card>
    </div>
  )
}
