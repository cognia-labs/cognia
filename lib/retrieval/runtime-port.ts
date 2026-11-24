// The retrieval module's `retrieval-runtime` port
// (`types/modules/ports/retrieval-runtime.ts`): the shared vector adapters,
// and the PII-gated query embedding, for kernel callers.

import type { RetrievalRuntimePort } from "@/types/modules/ports/retrieval-runtime"
import { tryBuildRetrievalVectorDeps } from "./runtime"
import { generateSafeEmbedding } from "./safe-embedding"

export const port: RetrievalRuntimePort = {
  vectorDeps: tryBuildRetrievalVectorDeps,
  embedQuery: async (text, input) => {
    const result = await generateSafeEmbedding(text, input)
    return { embedding: result.embedding }
  },
}
