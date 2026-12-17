/**
 * Public entry point for the browser-only Transformers.js runtime package.
 * Re-exports the lazy worker manager, capability detector, model presets, and contract types.
 */

export { TransformersManager, TransformersManagerError, getTransformersManager } from "./manager"
export { getTransformersCapabilities } from "./capabilities"
export { TRANSFORMERS_MODEL_PRESETS, getModelPresetsForTask } from "./models"
export type { TransformersModelPreset } from "./models"
export type {
  TransformersBatchEmbeddingResult,
  TransformersCachePolicy,
  TransformersCapabilities,
  TransformersDevice,
  TransformersDtype,
  TransformersEmbeddingOptions,
  TransformersEmbeddingResult,
  TransformersErrorCode,
  TransformersInferenceOptions,
  TransformersInferenceResult,
  TransformersLoadedModel,
  TransformersModelProgress,
  TransformersRequestOptions,
  TransformersRuntimeStatus,
  TransformersTask,
} from "./types"
