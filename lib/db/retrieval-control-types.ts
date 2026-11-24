import type { IndexGeneration, PersistedRetrievalTrace, RetrievalJob } from "@cognia/rag"
export type {
  RetrievalEncryptedContentKind,
  RetrievalEncryptedContentRow,
  RetrievalProfileRow,
  RetrievalTombstoneRow,
} from "@cognia/plugin-contract/lib/db/retrieval-control-types"

export type RetrievalGenerationRow = IndexGeneration
export type RetrievalJobRow = RetrievalJob

export interface RetrievalActivePointerRow {
  corpusId: string
  generationId: string
  domain: IndexGeneration["domain"]
  profileFingerprint: string
  updatedAt: number
}

export interface RetrievalTraceRow extends PersistedRetrievalTrace {
  corpusId: string
  domain: IndexGeneration["domain"]
}

export interface RetrievalRuntimeStateRow {
  id: "global"
  killSwitchEngaged: boolean
  changedAt: number
  changedBy: "user" | "migration" | "safety"
  reasonCode?: string
}
