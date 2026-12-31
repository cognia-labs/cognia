"use client"

/**
 * What one attempt at a board task did and where it ran, read from the
 * execution run it ran as (ADR-0288 §1). The board and the issue show the same
 * attempt, so both render this below its result.
 */

import { useTranslations } from "next-intl"
import { RunEvidence } from "@/components/agent-runs/run-evidence"
import { SkillSuggestionCard } from "@/components/chat/skill-suggestion-card"
import { useExecutionRunDetail } from "@/hooks/agent-runs/use-execution-run-detail"
import { useModelLabel } from "@/hooks/ai/use-model-label"
import { readAttemptResult } from "@/lib/agent-tasks/attempt-result"
import { useProjectStore } from "@/stores/project/project-store"
import type { AgentTask, AgentTaskAttempt } from "@/types/agent/agent-task"

export interface AttemptEvidenceProps {
  task: Pick<AgentTask, "projectId" | "executionContext">
  attempt: AgentTaskAttempt & { executionRunId: string }
  /** The computer that keeps the tasks, when this device is not it. */
  remoteHostName?: string
}

export function AttemptEvidence({ task, attempt, remoteHostName }: AttemptEvidenceProps) {
  const t = useTranslations("agentTaskBoard.placement")
  const modelLabel = useModelLabel()
  const projectId = task.projectId ?? task.executionContext?.projectId
  const workspace = useProjectStore((state) =>
    projectId ? state.projects.find((project) => project.id === projectId)?.name : undefined
  )
  const state = useExecutionRunDetail(attempt.executionRunId)
  const { run, detail } = state
  const model = attempt.model
    ? modelLabel({ model: attempt.model, providerId: attempt.providerId })
    : undefined
  const place = [
    remoteHostName ?? t("thisComputer"),
    projectId ? (workspace ?? t("unknownWorkspace")) : t("noWorkspace"),
    ...(model ? [model] : []),
  ].join(" · ")
  const succeeded = attempt.status === "completed" || attempt.status === "review"
  const counted = run?.latestSnapshot

  return (
    <>
      <RunEvidence runId={attempt.executionRunId} state={state} ranOn={place} />
      {succeeded && counted ? (
        <SkillSuggestionCard
          source={{
            kind: "run",
            runId: attempt.id,
            ...(attempt.sessionId ? { sessionId: attempt.sessionId } : {}),
          }}
          outcome={{
            completed: true,
            turns: readAttemptResult(attempt.result).turns ?? 0,
            errorCount: counted.failedToolCount ?? 0,
            // A refused tool is among the failed ones.
            denialCount: 0,
            toolCallTotal: counted.toolCount ?? 0,
            passedTests: detail.verifications.reduce((n, row) => n + row.verification.passed, 0),
            failedTests: detail.verifications.reduce((n, row) => n + row.verification.failed, 0),
            commitCount: 0,
          }}
        />
      ) : null}
    </>
  )
}
