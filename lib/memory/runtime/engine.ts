import { createMemoryEngine } from "@cognia/memory"
import { createVectorWorkBudget } from "@cognia/memory/retrieve"

/**
 * The process's memory engine. Every recall goes through this one instance, so
 * the turn's surfaces share its lexical indexes and its limit on concurrent
 * vector lookups.
 */
export const memoryEngine = createMemoryEngine({ vectorWork: createVectorWorkBudget() })
