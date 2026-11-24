/**
 * What the retrieval module contributes to the prompt catalog (ADR-0250 §14
 * prompt contributions): the reranker's system prompt and its per-call
 * request. Each definition stays beside the code that resolves it.
 */

import type { ModulePromptsModule } from "@/lib/modules/manifest-types"
import { LLM_RERANK_REQUEST_PROMPT, LLM_RERANK_SYSTEM_PROMPT } from "./rerank"

export const prompts: ModulePromptsModule["prompts"] = [
  LLM_RERANK_SYSTEM_PROMPT,
  LLM_RERANK_REQUEST_PROMPT,
]
