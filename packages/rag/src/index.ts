/**
 * Cognia retrieval toolkit
 *
 * The retrieval kernel and its building blocks:
 * - Hybrid search (BM25 + vector)
 * - Reranking
 * - Query expansion
 * - Context assembly, citations, grading and guardrails
 */

// Canonical retrieval contracts and outbound embedding boundary
export * from "./retrieval-profile"
export * from "./safe-embedding-gateway"
export * from "./retrieval-kernel"
export * from "./control-plane"

// Hybrid Search
export {
  type BM25Config,
  type HybridSearchConfig,
  type SearchDocument,
  type HybridSearchResult,
  BM25Index,
  HybridSearchEngine,
  reciprocalRankFusion,
  normalizeScores,
  deduplicateResults,
  createHybridSearchEngine,
} from "./hybrid-search"

// Reranking
export {
  type RerankDocument,
  type RerankResult,
  type RerankConfig,
  rerankWithLLM,
  rerankWithCohere,
  rerankWithHeuristics,
  rerankWithMMR,
  rerank,
  filterByRelevance,
  boostByMetadata,
  boostByRecency,
} from "./reranker"

// Query Expansion
export {
  type QueryExpansionConfig,
  type ExpandedQuery,
  generateQueryVariants,
  generateHypotheticalAnswer,
  rewriteQuery,
  extractKeywords,
  generateSynonyms,
  expandWithSynonyms,
  buildExpandedKeywordQuery,
  expandQuery,
  decomposeQuery,
  generateStepBackQuery,
  mergeQueryResults,
} from "./query-expansion"

// Dynamic Context Manager
export {
  type ContextManagerConfig,
  type ContextBudget,
  type ChunkWithScore,
  type ContextSelectionResult,
  DynamicContextManager,
  createContextManager,
  getModelContextLimits,
} from "./context-manager"

// Citation Formatter
export {
  type CitationStyle,
  type CitationOptions,
  type Citation,
  type FormattedCitation,
  formatCitations,
  formatContextWithCitations,
  generateReferenceList,
  addInlineCitations,
  CITATION_STYLE_INFO,
  getAvailableCitationStyles,
} from "./citation-formatter"

// Retrieval Grader (Corrective RAG)
export {
  type RetrievalGraderConfig,
  type GradedDocument,
  type GradingResult,
  gradeDocumentHeuristic,
  gradeDocumentLLM,
  gradeRetrievedDocuments,
  isRetrievalSufficient,
} from "./retrieval-grader"

// Answer Grounding (Self-Reflective RAG)
export {
  type GroundingCheckConfig,
  type GroundingCheckResult,
  type GroundingPath,
  type GroundingClaim,
  type ClaimSupport,
  type GroundingResult,
  type GroundingOptions,
  checkGroundingHeuristic,
  checkGroundingLLM,
  checkAnswerGrounding,
  isAnswerGrounded,
  groundAnswer,
  attachGroundingToTrace,
} from "./answer-grounding"

// RAG Guardrails (Input/Output Safety)
export {
  type GuardrailsConfig,
  type SanitizationResult,
  type ValidationResult,
  type ConfidenceAssessment,
  sanitizeQuery,
  validateRetrievalInput,
  assessConfidence,
  detectLowConfidence,
} from "./rag-guardrails"

// CJK Tokenizer (Multilingual Support)
export {
  isCJKChar,
  isCJKText,
  detectCJKLanguage,
  tokenizeCJK,
  tokenizeMultilingual,
  estimateCJKTokenCount,
  CJK_STOP_WORDS,
  CHINESE_STOP_WORDS,
  JAPANESE_STOP_WORDS,
  KOREAN_STOP_WORDS,
} from "./cjk-tokenizer"

// Embedding Cache (LRU)
export {
  type EmbeddingCacheConfig,
  type EmbeddingCacheStats,
  EmbeddingCache as RAGEmbeddingCache,
  createEmbeddingCache as createRAGEmbeddingCache,
  getGlobalEmbeddingCache,
  resetGlobalEmbeddingCache,
} from "./embedding-cache"
