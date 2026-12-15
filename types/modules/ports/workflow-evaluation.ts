import type { EvalCase, EvalDataset, EvalReport } from "@cognia/eval-core"
import type { ComponentType } from "react"
import type { CogniaDB } from "@/lib/db/schema"

/** Eval owns the evidence and its storage, Workflow owns the release policy. */
export interface WorkflowEvaluationPort {
  /** Include these stores in the release write transaction before reading evidence. */
  readonly tables: readonly string[]
  read(
    db: CogniaDB,
    target: { workflowId: string; versionId?: string; datasetId?: string }
  ): Promise<{
    report?: EvalReport
    dataset?: EvalDataset
    cases: EvalCase[]
    snapshotMatches: boolean
  }>
  loadDialog(): Promise<
    ComponentType<{
      datasetId: string
      pinnedWorkflow: { workflowId: string; versionId: string; split?: string }
      onClose: () => void
      onComplete: (runCount: number) => void
    }>
  >
}

declare module "@/lib/modules/ports" {
  interface PortMap {
    "workflow-evaluation": WorkflowEvaluationPort
  }
}
