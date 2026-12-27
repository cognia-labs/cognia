// The retrieval module's `retrieval-runtime` port
// (`types/modules/ports/retrieval-runtime.ts`): the shared vector adapters,
// the PII-gated query embedding, and the model choices a provider edit leaves
// nothing to run on, for kernel callers.

import type { RetrievalRuntimePort } from "@/types/modules/ports/retrieval-runtime"
import { tryBuildRetrievalVectorDeps } from "./runtime"
import { generateSafeEmbedding } from "./safe-embedding"
import { clearRetrievalModels } from "./settings-store"

export const port: RetrievalRuntimePort = {
  vectorDeps: tryBuildRetrievalVectorDeps,
  embedQuery: async (text, input) => {
    const result = await generateSafeEmbedding(text, input)
    return { embedding: result.embedding }
  },
  clearModels: clearRetrievalModels,
}
