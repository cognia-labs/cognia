"use client"

import { useSyncExternalStore } from "react"
import { useTranslations } from "next-intl"
import Link from "next/link"
import Image from "next/image"
import { Button } from "@/components/ui/button"
import {
  AlertDialog,
  AlertDialogTrigger,
  AlertDialogContent,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogCancel,
  AlertDialogAction,
} from "@/components/ui/alert-dialog"
import { useAccountStore } from "@/stores/account/account-store"
import {
  getActiveRemoteEndpoint,
  getActiveRemoteTransport,
  subscribeActiveRemoteTransport,
} from "@/lib/tauri/transport-routing"
import { useManagedDesktopResults } from "@/hooks/agent-runs/use-managed-desktop-results"
import type { ManagedDesktopResultsFilter } from "@/lib/automation/managed-desktop-results-client"
import { buildSessionHref } from "@/lib/chat/message-permalink"
import { managedDesktopAcceptanceRunId } from "@/lib/execution/managed-desktop-results"
import { RunStopReceiptStepper, type RunStopReceiptStepperProps } from "./run-stop-receipt-stepper"

export interface ManagedDesktopResultsProps extends ManagedDesktopResultsFilter {
  /** Optional real ADR-0244 stop & quota release receipt from the Host (never fabricated). */
  stopReceipt?: Omit<RunStopReceiptStepperProps, "className">
}

const noRemote = () => null
/** Each account/Host receives fresh state; terminal parent controls are never reused for review. */
export function ManagedDesktopResults(props: ManagedDesktopResultsProps) {
  const account = useAccountStore((state) => (state.locked ? null : state.unlockedAccountId))
  const remote = useSyncExternalStore(
    subscribeActiveRemoteTransport,
    getActiveRemoteTransport,
    noRemote
  )
  if (!account || (!props.runId && !props.conversationId && !props.taskId)) return null
  return (
    <ResultHistory
      key={`${account}:${remote ? (getActiveRemoteEndpoint()?.remoteHost?.id ?? "remote") : "local"}:${props.runId ?? ""}:${props.conversationId ?? ""}:${props.taskId ?? ""}`}
      {...props}
    />
  )
}
function ResultHistory({ stopReceipt, ...props }: ManagedDesktopResultsProps) {
  const t = useTranslations("settings.managedDesktops.results")
  const state = useManagedDesktopResults(props)
  return (
    // Folded until there is a result: most runs have none, and the notes below
    // are about the feature, not about the run.
    <details
      role="region"
      aria-label={t("title")}
      open={state.records.length > 0}
      className="space-y-3 border-t pt-3"
    >
      <summary className="cursor-pointer text-xs font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">
        {t("title")}
      </summary>
      <p
        className="text-xs text-muted-foreground"
        data-dormant="managed-desktop-acceptance-execution"
      >
        {t("dormant")}
      </p>
      <p className="text-xs text-muted-foreground">{t("private")}</p>
      {state.loading ? <p className="text-xs text-muted-foreground">{t("loading")}</p> : null}
      {state.error ? (
        <p role="alert" className="text-xs text-muted-foreground">
          {t("unavailable")}
        </p>
      ) : null}
      {!state.loading && !state.error && !state.records.length ? (
        <p className="text-xs text-muted-foreground">{t("empty")}</p>
      ) : null}
      {state.records.map((result) => (
        <article key={result.binding.acceptanceId} className="space-y-2 rounded border p-3">
          <p className="font-mono text-xs break-all">
            {t("commit", { commit: result.binding.commit })}
          </p>
          <p className="text-xs break-all">
            {t("source", { task: result.binding.taskId, run: result.binding.parentRunId })}
          </p>
          <p className="text-xs break-all">
            {t("acceptance", { id: managedDesktopAcceptanceRunId(result.binding.acceptanceId) })}
          </p>
          <Link
            href={`/agent-runs?run=${encodeURIComponent(managedDesktopAcceptanceRunId(result.binding.acceptanceId))}`}
            className="mr-3 text-sm underline"
          >
            {t("openRun")}
          </Link>
          {result.binding.originRunRef ? (
            <p className="text-xs">{t("origin", { run: result.binding.originRunRef })}</p>
          ) : null}
          <Link
            href={`/${buildSessionHref(result.binding.sessionId)}`}
            className="text-sm underline"
          >
            {t("openConversation")}
          </Link>
          {result.agentVerdict ? (
            <div>
              <p>
                {t("agentVerdict", { outcome: t(`outcome.${result.agentVerdict.input.outcome}`) })}
              </p>
              <p className="text-xs">
                {t("provenance", {
                  principal: result.agentVerdict.input.principalId,
                  at: new Date(result.agentVerdict.recordedAt).toISOString(),
                })}
              </p>
              <p className="text-sm whitespace-pre-wrap">{result.agentVerdict.input.summary}</p>
            </div>
          ) : (
            <p>{t("noAgentVerdict")}</p>
          )}
          {result.systemOutcome ? (
            <p>{t("systemOutcome", { outcome: t(`outcome.${result.systemOutcome.outcome}`) })}</p>
          ) : null}
          <ul className="space-y-2">
            {result.binding.criteria.map((criterion) => {
              const outcome =
                result.agentVerdict?.input.criteria.find(
                  (item) => item.criterionId === criterion.id
                )?.outcome ?? "incomplete"
              return (
                <li key={criterion.id}>
                  <p>
                    {criterion.text}: {t(`criterion.${outcome}`)}
                  </p>
                  {result.artifacts
                    .filter((artifact) => artifact.criterionId === criterion.id)
                    .map((artifact) => {
                      const url = state.previews[`${result.binding.acceptanceId}:${artifact.id}`]
                      return (
                        <div key={artifact.id}>
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={state.busy || Boolean(url)}
                            onClick={() => void state.viewEvidence(result, artifact.id)}
                          >
                            {t("viewScreenshot", {
                              kind: t(`capture.${artifact.kind}`),
                              at: new Date(artifact.capturedAt).toISOString(),
                            })}
                          </Button>
                          {url ? (
                            <Image
                              src={url}
                              unoptimized
                              width={artifact.width}
                              height={artifact.height}
                              alt={t("screenshotAlt", { criterion: criterion.text })}
                              className="mt-2 max-h-96 max-w-full object-contain"
                            />
                          ) : null}
                        </div>
                      )
                    })}
                </li>
              )
            })}
          </ul>
          {result.evidenceLimitReached ? <p>{t("limitReached")}</p> : null}
          {result.cleanupPending ? <p>{t("cleanupPending")}</p> : null}
          {stopReceipt ? <RunStopReceiptStepper {...stopReceipt} /> : null}
          <div className="space-y-2 border-t pt-2">
            <h4 className="text-sm font-medium">{t("humanApproval")}</h4>
            <p className="text-xs text-muted-foreground">{t("independent")}</p>
            {!result.humanApprovals.length ? <p>{t("notReviewed")}</p> : null}
            {result.humanApprovals.map((approval) => (
              <p key={approval.revision} className="text-xs">
                {t("approval", {
                  revision: approval.revision,
                  decision: t(`decision.${approval.input.decision}`),
                  principal: approval.input.principalId,
                  at: new Date(approval.recordedAt).toISOString(),
                })}
              </p>
            ))}
            <div className="flex gap-2">
              <Button
                size="sm"
                disabled={state.busy || !(result.agentVerdict || result.systemOutcome)}
                onClick={() => void state.approve(result, "approved")}
              >
                {t("approve")}
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={state.busy || !(result.agentVerdict || result.systemOutcome)}
                onClick={() => void state.approve(result, "rejected")}
              >
                {t("reject")}
              </Button>
            </div>
          </div>
          <AlertDialog>
            <AlertDialogTrigger asChild>
              <Button size="sm" variant="outline" disabled={state.busy}>
                {t("delete")}
              </Button>
            </AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>{t("deleteTitle")}</AlertDialogTitle>
                <AlertDialogDescription>{t("deleteDescription")}</AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>{t("cancel")}</AlertDialogCancel>
                <AlertDialogAction onClick={() => void state.remove(result)}>
                  {t("deleteConfirm")}
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </article>
      ))}
    </details>
  )
}
