/**
 * Browser-only Transformers.js runtime contracts.
 * Defines task identifiers, request/result types, and worker message protocols without runtime imports.
 */

/** Execution backend used by Transformers.js inside the browser worker. */
export type TransformersDevice = "wasm" | "webgpu"

/** Model weight quantization precision passed to Transformers.js. */
export type TransformersDtype = "fp32" | "fp16" | "q8" | "q4"

/** Supported Hugging Face pipeline task identifiers. */
export type TransformersTask =
  | "automatic-speech-recognition"
  | "depth-estimation"
  | "feature-extraction"
  | "fill-mask"
  | "image-classification"
  | "image-segmentation"
  | "image-to-text"
  | "object-detection"
  | "question-answering"
  | "sentence-similarity"
  | "summarization"
  | "text-classification"
  | "text-generation"
  | "text-to-speech"
  | "text2text-generation"
  | "token-classification"
  | "translation"
  | "zero-shot-classification"

/** Machine-readable error codes emitted by the worker and manager. */
export type TransformersErrorCode =
  | "runtime_unavailable"
  | "worker_unavailable"
  | "worker_runtime_error"
  | "request_timeout"
  | "manager_disposed"
  | "invalid_request"
  | "model_load_failed"
  | "out_of_memory"
  | (string & {})

/** Controls LRU pipeline retention inside the background worker. */
export interface TransformersCachePolicy {
  enabled?: boolean
  maxCachedModels?: number
}

/** Common execution options shared by model loading, inference, and embedding calls. */
export interface TransformersRequestOptions {
  signal?: AbortSignal
  device?: TransformersDevice
  dtype?: TransformersDtype
  timeoutMs?: number
  cache?: TransformersCachePolicy
  onProgress?: (progress: TransformersModelProgress) => void
}

/** Task-specific decoding and classification options for generic pipeline inference. */
export interface TransformersInferenceOptions extends TransformersRequestOptions {
  topK?: number
  temperature?: number
  maxNewTokens?: number
  maxLength?: number
  language?: string
  returnTimestamps?: boolean | "word"
  /** Whisper window duration. The pipeline overlaps windows and merges tokens. */
  chunkLengthSeconds?: number
  candidateLabels?: string[]
  hypothesisTemplate?: string
}

/** Options for sentence and batch embedding extraction. */
export interface TransformersEmbeddingOptions extends TransformersRequestOptions {
  pooling?: "mean" | "cls" | "max"
  normalize?: boolean
  batchSize?: number
}

/** Single-text embedding vector and timing metadata. */
export interface TransformersEmbeddingResult {
  embedding: number[]
  modelId: string
  dimension: number
  duration: number
}

/** Batch embedding vectors and aggregate timing metadata. */
export interface TransformersBatchEmbeddingResult {
  embeddings: number[][]
  modelId: string
  dimension: number
  duration: number
}

/** Generic pipeline inference output and timing metadata. */
export interface TransformersInferenceResult<T = unknown> {
  task: TransformersTask
  modelId: string
  output: T
  duration: number
}

/** Metadata for a model pipeline currently cached in the worker. */
export interface TransformersLoadedModel {
  task: TransformersTask
  modelId: string
  device: TransformersDevice
  dtype: TransformersDtype
  loadedAt: number
  lastUsedAt: number
}

/** Snapshot of worker liveness and cached model pipelines. */
export interface TransformersRuntimeStatus {
  workerAlive: boolean
  models: TransformersLoadedModel[]
}

/** Browser feature detection result for Web Worker, WebGPU, and WASM support. */
export interface TransformersCapabilities {
  available: boolean
  worker: boolean
  webgpu: boolean
  wasm: true
  recommendedDevice: TransformersDevice
}

/** Normalized model download and initialization progress update. */
export interface TransformersModelProgress {
  task?: TransformersTask
  modelId: string
  status: "initiating" | "downloading" | "loading" | "ready"
  progress: number
  loaded?: number
  total?: number
  file?: string
}

interface WorkerRuntimeConfig {
  task: TransformersTask
  modelId: string
  device: TransformersDevice
  dtype: TransformersDtype
  cache: Required<TransformersCachePolicy>
}

/** Worker request message for batch text embedding extraction. */
export interface TransformersWorkerEmbedRequest {
  id: string
  type: "embed"
  payload: Omit<WorkerRuntimeConfig, "task"> & {
    texts: string[]
    pooling: "mean" | "cls" | "max"
    normalize: boolean
  }
}

/** Worker request message to preload and cache a model pipeline. */
export interface TransformersWorkerLoadRequest {
  id: string
  type: "load"
  payload: WorkerRuntimeConfig
}

/** Worker request message to run task inference on a model pipeline. */
export interface TransformersWorkerInferRequest {
  id: string
  type: "infer"
  payload: WorkerRuntimeConfig & {
    input: unknown
    inferenceOptions: Record<string, unknown>
  }
}

/** Worker request message to dispose one or all cached pipelines. */
export interface TransformersWorkerDisposeRequest {
  id: string
  type: "dispose"
  payload: { task?: TransformersTask; modelId?: string }
}

/** Worker request message to query currently loaded model pipelines. */
export interface TransformersWorkerStatusRequest {
  id: string
  type: "status"
  payload: Record<string, never>
}

/** Union of all request messages accepted by the Transformers.js worker. */
export type TransformersWorkerRequest =
  | TransformersWorkerEmbedRequest
  | TransformersWorkerLoadRequest
  | TransformersWorkerInferRequest
  | TransformersWorkerDisposeRequest
  | TransformersWorkerStatusRequest

/** Union of all response and progress messages posted by the Transformers.js worker. */
export type TransformersWorkerResponse =
  | { id: string; type: "progress"; progress: TransformersModelProgress }
  | { id: string; type: "embedding-result"; embeddings: number[][]; duration: number }
  | { id: string; type: "loaded"; model: TransformersLoadedModel }
  | ({ id: string; type: "inference-result" } & TransformersInferenceResult)
  | { id: string; type: "status"; models: TransformersLoadedModel[] }
  | { id: string; type: "disposed" }
  | { id: string; type: "error"; error: string; errorCode: TransformersErrorCode }
