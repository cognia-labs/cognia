import { SCORING_VERSION } from "@cognia/eval-core"
import { hashCases } from "@/lib/db/eval-dataset-versions"
import type { CogniaDB } from "@/lib/db/schema"
import type { WorkflowEvaluationPort } from "@/types/modules/ports/workflow-evaluation"

const tables = [
  "evalRuns",
  "evalDatasets",
  "evalCases",
  "evalDatasetVersions",
] as const satisfies readonly (keyof CogniaDB)[]

export const port: WorkflowEvaluationPort = {
  tables,
  read(db, target) {
    // Joins the caller's transaction during publication. Preflight also needs
    // one consistent snapshot when no enclosing transaction exists.
    return db.transaction("r", tables, async () => {
      const candidates = target.datasetId
        ? db.evalRuns
            .where("[datasetId+createdAt]")
            .between([target.datasetId, 0], [target.datasetId, Infinity])
        : db.evalRuns.orderBy("createdAt")
      const report = target.versionId
        ? await candidates
            .reverse()
            .filter(
              (candidate) =>
                candidate.status === "completed" &&
                candidate.scoringVersion === SCORING_VERSION &&
                candidate.config?.targetKind === "workflow" &&
                candidate.config.targetId === target.workflowId &&
                candidate.config.targetVersionId === target.versionId
            )
            .first()
        : undefined
      const datasetId = target.datasetId ?? report?.datasetId
      const dataset = datasetId ? await db.evalDatasets.get(datasetId) : undefined
      if (!report || !dataset) return { report, dataset, cases: [], snapshotMatches: false }
      const cases = await db.evalCases.where("datasetId").equals(dataset.id).toArray()
      const version = report.datasetVersionId
        ? await db.evalDatasetVersions.get(report.datasetVersionId)
        : undefined
      const snapshotMatches = Boolean(
        version &&
        version.datasetId === dataset.id &&
        version.version === dataset.version &&
        version.casesHash === hashCases(cases)
      )
      return { report, dataset, cases, snapshotMatches }
    })
  },
  loadDialog: async () => (await import("@/components/eval/run-config-dialog")).RunConfigDialog,
}
