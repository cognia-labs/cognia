import type { ModuleWorkflowNodesModule } from "@/lib/modules/manifest-types"
import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import { createKnowledgeBaseSource, getKnowledgeBaseSourcesByIds } from "@/lib/db/knowledge-bases"
import { getDb } from "@/lib/db/schema"
import { persistKnowledgeBaseChunks } from "@/lib/knowledge-base/ingest/persist"
import { proxyFetch } from "@/lib/network/proxy-fetch"
import type { prepareChunks } from "@/lib/retrieval/ingest/chunk"
import { buildRetrievalIngestDeps, ingestStoreOf } from "@/lib/retrieval/ingest/deps"
import { EmbeddingPiiLeakError, embedGatedChunks } from "@/lib/retrieval/ingest/embed"
import { generationProfileFingerprint } from "@/lib/retrieval/fingerprint"
import { parseSource, type ParsedSource } from "@/lib/retrieval/ingest/parse"
import { runTwinPdfOcrWithProvenance } from "@/lib/retrieval/ingest/ocr-fallback"
import {
  redactText,
  translateOffsetsThroughRedaction,
  restoreOffsetsThroughRedaction,
} from "@cognia/redact"
import type {
  TwinSourceFormat,
  TwinSourceKind,
  VectorBackend,
} from "@cognia/plugin-contract/types/twin/index"
import type { RagEmbeddingProvider } from "@cognia/provider-embedding/embedding-catalog"
import type {
  StepExecutionContext,
  StepExecutionResult,
} from "@cognia/plugin-contract/types/workflow/visual"
import {
  openWorkflowKnowledgeArtifact,
  storeWorkflowKnowledgeArtifact,
} from "@/lib/workflow/knowledge/artifacts"
import { registerNodeExecutor } from "@/lib/workflow/nodes/registry"
import { nonRetryable, sha256Hex } from "@/lib/workflow/nodes/shared/executor-support"

const MAX_SOURCE_BYTES = 20 * 1024 * 1024

type RedactionMap = ReturnType<typeof redactText>["map"]

interface ParsedArtifact {
  knowledgeBaseId: string
  sourceId: string
  fingerprint: string
  document: ParsedSource
}

interface TransformedArtifact extends Omit<ParsedArtifact, "document"> {
  title: string
  structure?: ParsedSource["structure"]
  format: TwinSourceFormat
  originalText: string
  redactedText: string
  redactionMap: RedactionMap
  baseMetadata: ParsedSource["baseMetadata"]
  pageMap?: ParsedSource["pageMap"]
}

interface ChunkArtifact extends Pick<
  TransformedArtifact,
  "knowledgeBaseId" | "sourceId" | "fingerprint" | "originalText" | "structure" | "title" | "format"
> {
  chunks: Array<ReturnType<typeof prepareChunks>[number] & { contentRedacted: string }>
}

interface EmbeddedArtifact extends ChunkArtifact {
  vectorBackend: VectorBackend
  /** The model the vectors came from; absent for a keyword-only artifact. */
  embeddingModel?: { provider: RagEmbeddingProvider; model: string }
  /** Empty when no embedding is configured: the chunks are published as keyword rows. */
  embeddings: number[][]
}

interface IndexedArtifact extends EmbeddedArtifact {
  dimensions?: number
  validated: true
}

function required(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) throw nonRetryable(`${field} is required`)
  return value.trim()
}

function sourceKind(format: TwinSourceFormat): TwinSourceKind {
  if (format === "code" || format === "git-repo") return "code"
  if (format === "mbox" || format === "eml") return "email"
  if (format.endsWith("-export")) return "chat"
  return "document"
}

function isFormat(value: string): value is TwinSourceFormat {
  return [
    "markdown",
    "pdf",
    "docx",
    "xlsx",
    "pptx",
    "odt",
    "odp",
    "html",
    "csv",
    "epub",
    "rtf",
    "code",
    "chatgpt-export",
    "claude-export",
    "gemini-export",
    "slack-export",
    "lark-export",
    "dingtalk-export",
    "wechat-export",
    "mbox",
    "eml",
    "git-repo",
  ].includes(value)
}

function artifactScope(ctx: StepExecutionContext) {
  return { accountId: getActiveAccountId(), runId: ctx.runId }
}

function base64Bytes(value: string): Uint8Array {
  const decoded = atob(value)
  return Uint8Array.from(decoded, (character) => character.charCodeAt(0))
}

export async function runKnowledgeSource(ctx: StepExecutionContext): Promise<StepExecutionResult> {
  const params = ctx.params as {
    knowledgeBaseId?: string
    sourceMode?: "text" | "web" | "existing"
    sourceId?: string
    sourceKey?: string
    title?: string
    format?: string
    content?: string
    url?: string
  }
  const knowledgeBaseId = required(params.knowledgeBaseId, "knowledgeBaseId")
  const mode = params.sourceMode ?? "text"
  if (mode === "existing") {
    const sourceId = required(params.sourceId, "sourceId")
    const [source] = await getKnowledgeBaseSourcesByIds([sourceId])
    if (!source || source.knowledgeBaseId !== knowledgeBaseId) {
      throw nonRetryable("Existing Knowledge Base source was not found")
    }
    return {
      output: { knowledgeBaseId, sourceId, fingerprint: source.fingerprint, changed: false },
    }
  }

  let content: string
  let originalLocation: string | undefined
  if (mode === "web") {
    const url = required(params.url, "url")
    const response = await proxyFetch(url, { signal: ctx.signal })
    if (!response.ok) throw new Error(`Knowledge source fetch failed with ${response.status}`)
    const announced = Number(response.headers.get("content-length") ?? 0)
    if (announced > MAX_SOURCE_BYTES) throw nonRetryable("Knowledge source exceeds 20 MiB")
    content = await response.text()
    originalLocation = url
  } else {
    content = required(params.content, "content")
  }
  const bytes = new TextEncoder().encode(content).byteLength
  if (bytes > MAX_SOURCE_BYTES) throw nonRetryable("Knowledge source exceeds 20 MiB")
  const formatValue = params.format ?? (mode === "web" ? "html" : "markdown")
  if (!isFormat(formatValue)) throw nonRetryable("Knowledge source format is unsupported")
  const fingerprint = await sha256Hex(content)
  const stableKey = params.sourceKey?.trim() || originalLocation || params.title?.trim()
  const sourceId =
    params.sourceId?.trim() ||
    (stableKey
      ? `kbs_sync_${(await sha256Hex(`${knowledgeBaseId}:${stableKey}`)).slice(0, 32)}`
      : undefined)
  const existing = sourceId ? await getDb().knowledgeBaseSources.get(sourceId) : undefined
  if (existing && existing.knowledgeBaseId !== knowledgeBaseId) {
    throw nonRetryable("Stable Knowledge Base source key belongs to another Knowledge Base")
  }
  if (existing?.fingerprint === fingerprint) {
    return { output: { knowledgeBaseId, sourceId: existing.id, fingerprint, changed: false } }
  }
  const title = params.title?.trim() || originalLocation || `Workflow source ${ctx.stepId}`
  const now = Date.now()
  if (existing) {
    await getDb().knowledgeBaseSources.put({
      ...existing,
      kind: sourceKind(formatValue),
      format: formatValue,
      title,
      content,
      contentEncoding: "utf8",
      originalLocation,
      bytes,
      fingerprint,
      status: "pending",
      chunkCount: 0,
      errorCode: undefined,
      updatedAt: now,
    })
    await getDb().knowledgeBases.update(knowledgeBaseId, { updatedAt: now })
    return { output: { knowledgeBaseId, sourceId: existing.id, fingerprint, changed: true } }
  }
  const source = await createKnowledgeBaseSource({
    ...(sourceId ? { id: sourceId } : {}),
    knowledgeBaseId,
    kind: sourceKind(formatValue),
    format: formatValue,
    title,
    content,
    contentEncoding: "utf8",
    originalLocation,
    bytes,
    fingerprint,
  })
  return { output: { knowledgeBaseId, sourceId: source.id, fingerprint, changed: true } }
}

export async function runKnowledgeParse(ctx: StepExecutionContext): Promise<StepExecutionResult> {
  const sourceId = required((ctx.params as { sourceId?: string }).sourceId, "sourceId")
  const [source] = await getKnowledgeBaseSourcesByIds([sourceId])
  if (!source) throw nonRetryable("Knowledge Base source was not found")
  const raw = {
    id: source.id,
    filename: source.originalLocation ?? source.title,
    format: source.format,
    ...(source.contentEncoding === "base64"
      ? { binary: base64Bytes(source.content) }
      : { text: source.content }),
  }
  // The parse and its OCR stop with the run.
  const document = await parseSource(raw, { signal: ctx.signal })
  const ocr = await runTwinPdfOcrWithProvenance(raw, document, { signal: ctx.signal })
  if (ocr) Object.assign(document, ocr)
  const ref = await storeWorkflowKnowledgeArtifact({
    ...artifactScope(ctx),
    stepId: ctx.stepId,
    stage: "parsed",
    value: {
      knowledgeBaseId: source.knowledgeBaseId,
      sourceId,
      fingerprint: source.fingerprint,
      document,
    },
  })
  return { output: { ...ref, sourceId, characters: document.embeddableText.length } }
}

export async function runKnowledgeTransform(
  ctx: StepExecutionContext
): Promise<StepExecutionResult> {
  const artifactId = required((ctx.params as { artifactId?: string }).artifactId, "artifactId")
  const parsed = await openWorkflowKnowledgeArtifact<ParsedArtifact>({
    ...artifactScope(ctx),
    artifactId,
    expectedStage: "parsed",
  })
  const redaction = redactText(
    parsed.document.embeddableText,
    parsed.document.baseMetadata.speakers ?? []
  )
  const pageMap = parsed.document.pageMap
    ? translateOffsetsThroughRedaction(parsed.document.pageMap, redaction.redacted, redaction.map)
    : undefined
  const ref = await storeWorkflowKnowledgeArtifact({
    ...artifactScope(ctx),
    stepId: ctx.stepId,
    stage: "transformed",
    value: {
      knowledgeBaseId: parsed.knowledgeBaseId,
      sourceId: parsed.sourceId,
      fingerprint: parsed.fingerprint,
      format: parsed.document.format,
      title: parsed.document.title,
      structure: parsed.document.structure,
      originalText: parsed.document.originalText,
      redactedText: redaction.redacted,
      redactionMap: redaction.map,
      baseMetadata: parsed.document.baseMetadata,
      pageMap,
    } satisfies TransformedArtifact,
  })
  return {
    output: {
      ...ref,
      sourceId: parsed.sourceId,
      piiRedacted: Object.keys(redaction.map).length > 0,
    },
  }
}

export async function runKnowledgeChunk(ctx: StepExecutionContext): Promise<StepExecutionResult> {
  const artifactId = required((ctx.params as { artifactId?: string }).artifactId, "artifactId")
  const transformed = await openWorkflowKnowledgeArtifact<TransformedArtifact>({
    ...artifactScope(ctx),
    artifactId,
    expectedStage: "transformed",
  })
  const { prepareChunks } = await import("@/lib/retrieval/ingest/chunk")
  const prepared = prepareChunks({
    redactedText: transformed.redactedText,
    originalText: transformed.originalText,
    format: transformed.format,
    baseMetadata: transformed.baseMetadata,
    ...(transformed.pageMap ? { pageMap: transformed.pageMap } : {}),
  })
  const chunks = restoreOffsetsThroughRedaction(
    prepared,
    transformed.redactedText,
    transformed.redactionMap
  ).map((chunk) => ({
    ...chunk,
    contentRedacted: chunk.content,
    content: transformed.originalText.slice(chunk.charStart, chunk.charEnd),
  }))
  const ref = await storeWorkflowKnowledgeArtifact({
    ...artifactScope(ctx),
    stepId: ctx.stepId,
    stage: "chunked",
    value: {
      knowledgeBaseId: transformed.knowledgeBaseId,
      sourceId: transformed.sourceId,
      fingerprint: transformed.fingerprint,
      originalText: transformed.originalText,
      structure: transformed.structure,
      title: transformed.title,
      format: transformed.format,
      chunks,
    } satisfies ChunkArtifact,
  })
  return { output: { ...ref, sourceId: transformed.sourceId, chunkCount: chunks.length } }
}

export async function runKnowledgeEmbed(ctx: StepExecutionContext): Promise<StepExecutionResult> {
  const artifactId = required((ctx.params as { artifactId?: string }).artifactId, "artifactId")
  const chunked = await openWorkflowKnowledgeArtifact<ChunkArtifact>({
    ...artifactScope(ctx),
    artifactId,
    expectedStage: "chunked",
  })
  // Keyword-first (ADR-0115 §12.4): without a configured embedding the chunks
  // pass through unembedded and are published as keyword rows.
  const deps = await buildRetrievalIngestDeps()
  const embedding = deps.vector?.embedding
  // The transform step redacted every chunk; the gate refuses the batch if
  // anything still leaks.
  const { embeddings } = embedding
    ? await embedGatedChunks(
        chunked.chunks.map((chunk) => chunk.contentRedacted),
        embedding,
        {
          profileId: `workflow-knowledge:${chunked.knowledgeBaseId}`,
          vectorBackend: deps.vectorBackend,
          signal: ctx.signal,
          traceId: ctx.traceId,
        }
      ).catch((error: unknown) => {
        // A retry would embed the same text again.
        if (error instanceof EmbeddingPiiLeakError) throw nonRetryable(error.message)
        throw error
      })
    : { embeddings: [] as number[][] }
  const ref = await storeWorkflowKnowledgeArtifact({
    ...artifactScope(ctx),
    stepId: ctx.stepId,
    stage: "embedded",
    value: {
      ...chunked,
      embeddings,
      vectorBackend: deps.vectorBackend,
      ...(embedding
        ? { embeddingModel: { provider: embedding.provider, model: embedding.model } }
        : {}),
    } satisfies EmbeddedArtifact,
  })
  return { output: { ...ref, sourceId: chunked.sourceId, vectorCount: embeddings.length } }
}

export async function runKnowledgeIndex(ctx: StepExecutionContext): Promise<StepExecutionResult> {
  const artifactId = required((ctx.params as { artifactId?: string }).artifactId, "artifactId")
  const embedded = await openWorkflowKnowledgeArtifact<EmbeddedArtifact>({
    ...artifactScope(ctx),
    artifactId,
    expectedStage: "embedded",
  })
  if (embedded.embeddings.length > 0 && embedded.chunks.length !== embedded.embeddings.length) {
    throw nonRetryable("Knowledge index chunk/vector count mismatch")
  }
  const dimensions = new Set(embedded.embeddings.map((vector) => vector.length))
  if (dimensions.size > 1 || embedded.embeddings.some((vector) => vector.length === 0)) {
    throw nonRetryable("Knowledge index vectors have inconsistent dimensions")
  }
  const dimension = dimensions.size === 1 ? [...dimensions][0] : undefined
  const ref = await storeWorkflowKnowledgeArtifact({
    ...artifactScope(ctx),
    stepId: ctx.stepId,
    stage: "indexed",
    value: { ...embedded, dimensions: dimension, validated: true } satisfies IndexedArtifact,
  })
  return {
    output: {
      ...ref,
      sourceId: embedded.sourceId,
      vectorCount: embedded.embeddings.length,
      dimensions: dimension,
    },
  }
}

export async function runKnowledgePublish(ctx: StepExecutionContext): Promise<StepExecutionResult> {
  const artifactId = required((ctx.params as { artifactId?: string }).artifactId, "artifactId")
  const indexed = await openWorkflowKnowledgeArtifact<IndexedArtifact>({
    ...artifactScope(ctx),
    artifactId,
    expectedStage: "indexed",
  })
  if (!indexed.validated) throw nonRetryable("Knowledge publish requires a validated artifact")
  if (indexed.embeddings.length > 0 && !indexed.embeddingModel) {
    throw nonRetryable("Knowledge vectors do not name the model that embedded them")
  }
  const deps = await buildRetrievalIngestDeps()
  const store = ingestStoreOf(deps)
  if (indexed.embeddings.length > 0 && (!store || deps.vectorBackend !== indexed.vectorBackend)) {
    throw nonRetryable("Knowledge vector store changed since the vectors were embedded")
  }
  const result = await persistKnowledgeBaseChunks({
    knowledgeBaseId: indexed.knowledgeBaseId,
    sourceId: indexed.sourceId,
    vectorBackend: indexed.vectorBackend,
    store,
    contentHash: indexed.fingerprint,
    expectedSourceFingerprint: indexed.fingerprint,
    signal: ctx.signal,
    documentSnapshot: {
      originalText: indexed.originalText,
      structure: indexed.structure,
      title: indexed.title,
      format: indexed.format,
    },
    profileFingerprint: generationProfileFingerprint({
      vectorBackend: indexed.vectorBackend,
      embedding: indexed.embeddingModel,
      dimensions: indexed.dimensions,
    }),
    chunks: indexed.chunks,
    embeddings: indexed.embeddings,
  })
  return {
    output: {
      knowledgeBaseId: indexed.knowledgeBaseId,
      sourceId: indexed.sourceId,
      generationId: result.generationId,
      chunkCount: result.rows.length,
      cleanupPending: result.cleanupPending ?? false,
    },
  }
}

for (const registration of [
  { kind: "knowledge.source" as const, execute: runKnowledgeSource, retryable: false },
  { kind: "knowledge.parse" as const, execute: runKnowledgeParse, retryable: true },
  { kind: "knowledge.transform" as const, execute: runKnowledgeTransform, retryable: true },
  { kind: "knowledge.chunk" as const, execute: runKnowledgeChunk, retryable: true },
  { kind: "knowledge.embed" as const, execute: runKnowledgeEmbed, retryable: true },
  { kind: "knowledge.index" as const, execute: runKnowledgeIndex, retryable: true },
  { kind: "knowledge.publish" as const, execute: runKnowledgePublish, retryable: false },
]) {
  registerNodeExecutor({ ...registration, typeVersion: 1 })
}

/**
 * The kinds this file registers, as the module's `workflowNodes`
 * contribution names them (ADR-0250 §14); the workflow engine checks them
 * once the import has run.
 */
export const workflowNodeKinds: ModuleWorkflowNodesModule["workflowNodeKinds"] = [
  "knowledge.source",
  "knowledge.parse",
  "knowledge.transform",
  "knowledge.chunk",
  "knowledge.embed",
  "knowledge.index",
  "knowledge.publish",
]
