/** How a memory job ends when it does not end with a result. */

import type { MemoryJob } from "@cognia/memory/types"
import { MemoryExtractionError } from "@cognia/memory/write"

/** Failed for now: it is tried again until its attempts run out. */
export class MemoryJobProcessingError extends Error {
  constructor(readonly code: string) {
    super(code)
  }
}

/** Trying again cannot change the answer: the job is skipped. */
export class MemoryJobTerminalError extends Error {
  constructor(readonly code: string) {
    super(code)
  }
}

/** Not yet. The job goes back to the queue and no attempt is counted. */
export class MemoryJobPostponedError extends Error {
  constructor(readonly nextAttemptAt: number) {
    super("memory_job_postponed")
  }
}

/**
 * The model answered in a format nobody can read, on the job's last attempt.
 * The same messages would fail the same way for every later job too, so their
 * learner moves on, and the failed job stays for a person to try again.
 */
export function isFinalUnreadableReply(
  job: Pick<MemoryJob, "attempt" | "maxAttempts">,
  error: unknown
): error is MemoryExtractionError {
  return (
    error instanceof MemoryExtractionError &&
    error.code === "extraction_parse_failed" &&
    (job.attempt ?? 1) >= (job.maxAttempts ?? 4)
  )
}
