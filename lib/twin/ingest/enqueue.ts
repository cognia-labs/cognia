import { createTwinJob, type TwinJobDraft } from "@/lib/db/twin-jobs"
import type { TwinJob } from "@cognia/plugin-contract/types/twin/index"

/**
 * Queue an ingest job for the worker to pick up. Returns the freshly-
 * created `TwinJob` row so the caller can subscribe to its progress.
 * The `kind` field is set to `"ingest"` automatically.
 *
 * Kept in its own leaf module so callers that only enqueue jobs do not pull
 * the full ingest/chunking/tokenization/embedding barrel (`./index`) and its
 * 1 MB `js-tiktoken/ranks/cl100k_base` table into the root runtime bundle.
 */
export async function enqueueIngestJob(draft: Omit<TwinJobDraft, "kind">): Promise<TwinJob> {
  return createTwinJob({ ...draft, kind: "ingest" })
}
