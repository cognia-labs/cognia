"use client"

import { useSyncExternalStore } from "react"
import { useTranslations } from "next-intl"

import { cn } from "@/lib/utils"
import {
  fileWatchStatusOf,
  subscribeWorkflowTriggerHealth,
  triggerRegistrationOf,
} from "@/lib/workflow/runtime/trigger-registration-health"
import { useInspectorExpressionCtx } from "./shared/inspector-context"

/**
 * How the published version's file watch is doing: what it watches, whether it
 * waits for its run, and why changes may be missing.
 */
export function FileWatchStatusNote() {
  const t = useTranslations("workflows.forms.fileWatch")
  const ctx = useInspectorExpressionCtx()
  const triggerId = ctx?.currentNodeId ?? ""
  const workflowId = ctx?.store.getState().baseWorkflow.id ?? ""
  const registration = useSyncExternalStore(
    subscribeWorkflowTriggerHealth,
    () => triggerRegistrationOf(workflowId, triggerId),
    () => undefined
  )
  const status = useSyncExternalStore(
    subscribeWorkflowTriggerHealth,
    () => fileWatchStatusOf(workflowId, triggerId),
    () => undefined
  )
  const problem = status?.problem
  const absent = () => {
    if (registration?.status === "failed") return t("failed", { error: registration.error ?? "" })
    if (registration?.status === "paired-host") return t("pairedHost")
    if (registration?.status === "unhosted") return t("unhosted")
    return t("notWatched")
  }
  return (
    <div
      className={cn(
        "mt-4 space-y-1 rounded-md border px-2.5 py-2 text-[11px]",
        problem || registration?.status === "failed"
          ? "border-wf-status-waiting/40 bg-wf-status-waiting/5"
          : "border-wf-status-running/40 bg-wf-status-running/5"
      )}
      role="status"
    >
      {status ? (
        <>
          <p className="break-all text-foreground">{t("watching", { root: status.root })}</p>
          {problem ? (
            <p className="break-words text-foreground">{t(`problem.${problem.code}`)}</p>
          ) : null}
          {problem?.detail ? (
            <p className="font-mono break-all text-muted-foreground">{problem.detail}</p>
          ) : null}
          {status.runId ? <p className="text-muted-foreground">{t("waiting")}</p> : null}
        </>
      ) : (
        <p className="break-words text-muted-foreground">{absent()}</p>
      )}
    </div>
  )
}
