/**
 * One run's reading budget (ADR-0115 §12): every reader of the run (the
 * knowledge bases', the workspace files', the twin's fragments) draws calls
 * and characters from it, so reading across domains never multiplies the
 * limit. Budgets belong to the run, never to tool arguments.
 */
import type { RetrievalReadingBudget } from "@/types/modules/ports/retrieval-domain"
import { failReading } from "@cognia/rag/reading-errors"
import type { KnowledgeReadingSettings } from "./settings"

export function createReadingBudget(
  settings: Pick<
    KnowledgeReadingSettings,
    "maxCalls" | "maxReadChars" | "totalReadChars" | "maxOutlineNodes"
  >
): RetrievalReadingBudget {
  let calls = 0
  let readChars = 0
  return {
    maxReadChars: settings.maxReadChars,
    maxOutlineNodes: settings.maxOutlineNodes,
    consumeCall() {
      if (calls >= settings.maxCalls) failReading("call_budget_exhausted")
      calls++
    },
    remainingChars: () => Math.max(0, settings.totalReadChars - readChars),
    debitChars(count) {
      readChars += Math.max(0, count)
    },
    report: () => ({
      calls,
      maxCalls: settings.maxCalls,
      readChars,
      totalReadChars: settings.totalReadChars,
    }),
  }
}
