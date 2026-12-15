import type { AddCaseInput } from "@/lib/db/eval-datasets"
import { getDb } from "@/lib/db/schema"
import { bulkAddCases, createDataset, getDataset } from "@/lib/db/eval-datasets"

export const EVAL_STARTER_DATASET_ID = "eval-lab-starter-v1"

export interface EvalStarterTemplateLabels {
  name: string
  description: string
}

function starterCases(): AddCaseInput[] {
  return Array.from({ length: 30 }, (_, index) => {
    const number = index + 1
    const marker = `COGNIA-EVAL-${String(number).padStart(2, "0")}`
    return {
      id: `starter-${number}`,
      input: `Return exactly this verification marker and no other text: ${marker}`,
      source: "synthetic" as const,
      split: "test",
      tags: ["starter", "deterministic", number % 2 === 0 ? "even" : "odd"],
      reference: { expectedOutput: marker, grading: { mode: "exact" as const } },
      metadata: { templateVersion: 1, sequence: number, purpose: "pipeline-smoke-test" },
    }
  })
}

export async function ensureEvalStarterDataset(
  labels: EvalStarterTemplateLabels
): Promise<NonNullable<Awaited<ReturnType<typeof getDataset>>>> {
  const db = getDb()
  return db.transaction(
    "rw",
    [db.evalDatasets, db.evalCases, db.evalAssets, db.evalDatasetVersions],
    async () => {
      const existing = await getDataset(EVAL_STARTER_DATASET_ID)
      if (existing) return existing
      const dataset = await createDataset({
        id: EVAL_STARTER_DATASET_ID,
        name: labels.name,
        description: labels.description,
        capability: "chat.qa.deterministic",
      })

      await bulkAddCases(dataset.id, starterCases(), { upsertBySourceId: true })
      return (await getDataset(dataset.id)) ?? dataset
    }
  )
}
