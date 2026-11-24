/**
 * Public surface of the twin runtime subsystem.
 */

export type {
  ApplyTwinContextDeps,
  ApplyTwinContextInput,
  ApplyTwinContextResult,
  TwinRuntimeEmbeddingConfig,
} from "./apply-twin-context"
export { applyTwinContext } from "./apply-twin-context"

export type { ApplyTemplateInput, AppliedTemplate } from "./system-prompt-template"
export { applySystemPromptTemplate } from "./system-prompt-template"

export type { FewShotSelectorInput, ScoredStyleSample } from "./few-shot-selector"
export { selectFewShotSamples } from "./few-shot-selector"

export type { TwinInjectLogEntry } from "./inject-log"
export { recordTwinInject, readTwinInjectLog, subscribeTwinInjectLog } from "./inject-log"

export type { TwinEmbeddingModelRef } from "./twin-embedding"
export { TWIN_EMBEDDING_REBUILD_REQUIRED, twinEmbeddingFingerprint } from "./twin-embedding"
export type { TwinEmbeddingPlan, TwinEmbeddingStatus } from "./twin-embedding-status"
export { getTwinEmbeddingStatus, loadTwinEmbeddingPlan } from "./twin-embedding-status"
