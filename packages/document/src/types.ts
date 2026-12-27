import type { DocumentChunk } from "@cognia/provider-embedding/chunking"

export type { DocumentChunk }

export const DOCUMENT_TYPE_VALUES = [
  "markdown",
  "code",
  "text",
  "json",
  "pdf",
  "word",
  "excel",
  "csv",
  "html",
  "rtf",
  "epub",
  "presentation",
  "unknown",
] as const

export type DocumentType = (typeof DOCUMENT_TYPE_VALUES)[number]

export const KNOWLEDGE_FILE_TYPE_VALUES = [
  "text",
  "pdf",
  "code",
  "markdown",
  "json",
  "word",
  "excel",
  "csv",
  "html",
  "presentation",
  "rtf",
  "epub",
] as const

export type KnowledgeFileType = (typeof KNOWLEDGE_FILE_TYPE_VALUES)[number]

export interface DocumentMetadata {
  title?: string
  language?: string
  size: number
  lineCount: number
  wordCount: number
  createdAt?: Date
  modifiedAt?: Date
  tags?: string[]
  [key: string]: unknown
}

export interface DocumentSourceSegment {
  id: string
  text: string
  locator:
    | { type: "page"; page: number }
    | { type: "sheet"; sheet: string; range?: string }
    | { type: "slide"; slide: number }
    | { type: "text"; start: number; end: number }
}

/** UTF-16 character offsets are half-open in ProcessedDocument.content.
 * Lines and pages are 1-based and inclusive. Summaries are navigation only. */
export interface DocumentSection {
  id: string
  parentId?: string
  title: string
  level: number
  charStart: number
  charEnd: number
  lineStart: number
  lineEnd: number
  pageStart?: number
  pageEnd?: number
  summary?: string
}

/**
 * Where a page's text came from, and how far reading it got:
 * - `text`: the PDF's own text layer.
 * - `no-text-layer`: the text layer holds no text and no OCR ran, so whether
 *   the page is blank or a scan is unknown.
 * - `ocr`: recognised by OCR.
 * - `blank`: OCR ran and found no text.
 * - `ocr-failed`: OCR of the page failed; the page keeps what its text layer
 *   had, which may be nothing.
 */
export type DocumentPageStatus = "text" | "no-text-layer" | "ocr" | "blank" | "ocr-failed"

export interface DocumentPageRange {
  pageNumber: number
  charStart: number
  charEnd: number
  lineStart: number
  lineEnd: number
  status: DocumentPageStatus
  /**
   * 0–1, the mean confidence of the blocks the OCR provider recognised on the
   * page. Absent where the provider reports none: unknown, not certain.
   */
  confidence?: number
  bboxUnion?: { x: number; y: number; width: number; height: number }
}

/** A value a table cell stores: a spreadsheet's typed value, or text. */
export type DocumentTableValue = string | number | boolean | null

/**
 * One table cell, anchored at its top-left grid position (0-based). A position
 * a merge covers holds no cell of its own.
 */
export interface DocumentTableCell {
  row: number
  column: number
  rowSpan: number
  columnSpan: number
  /** What the cell shows; `"\n"` separates its lines. */
  text: string
  /** The value a spreadsheet cell stores; absent where the format holds text only. */
  value?: DocumentTableValue
  header?: boolean
}

/** A table as a typed grid. Markdown and plain text are projections of it. */
export interface DocumentTable {
  /** 1-based position among the document's tables. */
  index: number
  /** Where the table is: its sheet range, its page, or its span of the content. */
  locator?: DocumentSourceSegment["locator"]
  caption?: string
  rowCount: number
  columnCount: number
  /** Leading rows that head the table. */
  headerRowCount: number
  cells: DocumentTableCell[]
}

/**
 * How a document's text and structure were produced. Two parses with
 * the same `parseIdentityKey` read the same bytes the same way; any other
 * difference is a new parse, and a kept one says which code produced it.
 */
export interface DocumentParseIdentity {
  /**
   * The reader: `pdfjs`, `native-pdf`, `mammoth`, `sheetjs`, `odf`, `pptx`,
   * `anydoc`, `rtf`, `epub`, `csv`, `html`, `markdown`, `code`, `json`, `text`.
   */
  parser: string
  /** The version the reader reports about itself, where it reports one (AnyDoc). */
  parserVersion?: string
  /** `DOCUMENT_PROCESSING_VERSION` when the parse ran. */
  processingVersion: number
  /** A hash of the options that shape the output. */
  configHash: string
  /** Where the text came from: the file's own text, or OCR over its pages. */
  strategy: "native" | "ocr"
  /** The OCR provider, when `strategy` is `ocr`. */
  ocrProvider?: string
  /** The languages OCR read for. */
  languages?: string[]
  /** Epoch milliseconds the parse started and completed (OCR included). */
  startedAt: number
  completedAt: number
}

export interface DocumentStructure {
  version: 1
  contentHash: string
  textLength: number
  nodes: DocumentSection[]
  pages: DocumentPageRange[]
  /** How this structure was produced. */
  parse?: DocumentParseIdentity
  /** The document's tables as typed grids, where its format has tables. */
  tables?: DocumentTable[]
}

/** Canonical parsed source frozen with a successfully activated index generation. */
export interface DocumentSnapshot<TFormat extends string = string> {
  generationId: string
  contentHash: string
  originalText: string
  structure?: DocumentStructure
  title: string
  format: TFormat
  createdAt: number
}

export interface ProcessedDocument {
  id: string
  filename: string
  type: DocumentType
  content: string
  embeddableContent: string
  metadata: DocumentMetadata
  chunks?: DocumentChunk[]
  sourceSegments?: DocumentSourceSegment[]
  structure?: DocumentStructure
  parseResult?:
    | PDFParseResult
    | WordParseResult
    | ExcelParseResult
    | CSVParseResult
    | HTMLParseResult
    | PresentationParseResult
    | RTFParseResult
    | EPUBParseResult
  parseSummary?: ParseSummary
  parseDiagnostics?: ParseDiagnostic[]
}

export interface KnowledgeFile {
  id: string
  name: string
  type: KnowledgeFileType
  content: string
  size: number
  mimeType?: string
  originalSize?: number
  /** Keep the original text in content. Use this projection only for embedding. */
  embeddableContent?: string
  structure?: DocumentStructure
  pageCount?: number
  createdAt: Date
  updatedAt: Date
}

export interface Project {
  id: string
  name: string
  description?: string
  knowledgeBase?: KnowledgeFile[]
  metadata?: Record<string, unknown>
}

export interface MarkdownSection {
  level: number
  title: string
  content: string
  startLine: number
  endLine: number
}

export interface MarkdownParseResult {
  title?: string
  content: string
  sections: MarkdownSection[]
  frontmatter?: Record<string, unknown>
  links: { text: string; url: string }[]
  codeBlocks: { language: string; code: string }[]
  images: { alt: string; url: string }[]
  taskLists: TaskItem[]
  mathBlocks: MathBlock[]
  footnotes: Footnote[]
  admonitions: Admonition[]
}

export interface TaskItem {
  text: string
  checked: boolean
  line: number
}

export interface MathBlock {
  content: string
  displayMode: boolean
  line: number
}

export interface Footnote {
  id: string
  content: string
}

export type AdmonitionType =
  "note" | "tip" | "warning" | "caution" | "important" | "info" | "danger" | "abstract"

export interface Admonition {
  type: AdmonitionType
  title?: string
  content: string
}

export interface CodeFunction {
  name: string
  startLine: number
  endLine: number
  signature: string
  docstring?: string
}

export interface CodeClass {
  name: string
  startLine: number
  endLine: number
  methods: CodeFunction[]
  docstring?: string
}

export interface CodeImport {
  module: string
  items?: string[]
  line: number
}

export interface CodeParseResult {
  language: string
  imports: CodeImport[]
  functions: CodeFunction[]
  classes: CodeClass[]
  comments: string[]
  content: string
}

export interface PDFParseResult {
  text: string
  pageCount: number
  pages: PDFPage[]
  metadata: PDFMetadata
  outline?: PDFOutlineItem[]
  annotations?: PDFAnnotation[]
  /** Parser-level diagnostics (e.g. native-parse fallback) merged into
   *  `ProcessedDocument.parseDiagnostics` by the document processor. */
  diagnostics?: ParseDiagnostic[]
  /** Which reader produced it: the native (Tauri) parser or pdf.js. */
  engine?: "native-pdf" | "pdfjs"
}

/** A positioned text run in PDF points and the page’s own coordinate space. */
export interface PdfTextItem {
  text: string
  x: number
  y: number
  width: number
  height: number
}

export interface PDFPage {
  pageNumber: number
  text: string
  width: number
  height: number
  /** Spatial text items — only present on the native (Tauri liteparse) path. */
  items?: PdfTextItem[]
  /** True when the per-page/document item cap dropped this page's items. */
  itemsTruncated?: boolean
}

export interface PDFMetadata {
  title?: string
  author?: string
  subject?: string
  keywords?: string
  creator?: string
  producer?: string
  creationDate?: Date
  modificationDate?: Date
}

export interface PDFOutlineItem {
  title: string
  pageNumber?: number
  children: PDFOutlineItem[]
}

export interface PDFAnnotation {
  type: string
  content: string
  pageNumber: number
  rect?: { x: number; y: number; width: number; height: number }
}

export interface WordParseResult {
  text: string
  html: string
  messages: WordMessage[]
  images: WordImage[]
  metadata?: WordMetadata
  headings?: WordHeading[]
  /** The document's tables as typed grids, merged cells as spans. */
  tables?: DocumentTable[]
}

export interface WordMessage {
  type: "warning" | "error"
  message: string
}

export interface WordImage {
  contentType: string
  base64: string
}

export interface WordMetadata {
  title?: string
  author?: string
  lastModifiedBy?: string
  created?: Date
  modified?: Date
  revision?: number
  description?: string
  subject?: string
  keywords?: string
}

export interface WordHeading {
  level: number
  text: string
}

export interface ExcelParseResult {
  text: string
  sheets: ExcelSheet[]
  sheetNames: string[]
  sheetStats?: ExcelSheetStats[]
}

export interface ExcelSheet {
  name: string
  data: (string | number | boolean | null)[][]
  rowCount: number
  columnCount: number
  mergedCells?: string[]
}

export interface ExcelSheetStats {
  name: string
  rowCount: number
  columnCount: number
  mergedCellCount: number
  emptyRate: number
  columnTypes: Record<number, "string" | "number" | "date" | "boolean" | "mixed">
}

export interface CSVParseResult {
  text: string
  data: string[][]
  headers: string[]
  rowCount: number
  columnCount: number
  delimiter: string
}

export interface HTMLParseResult {
  text: string
  title?: string
  headings: HTMLHeading[]
  links: HTMLLink[]
  images: HTMLImage[]
  metadata: HTMLMetadata
  tables: DocumentTable[]
}

export interface HTMLHeading {
  level: number
  text: string
}

export interface HTMLLink {
  text: string
  href: string
  isExternal: boolean
}

export interface HTMLImage {
  src: string
  alt: string
  title?: string
}

export interface HTMLMetadata {
  title?: string
  description?: string
  keywords?: string[]
  author?: string
  ogTitle?: string
  ogDescription?: string
  ogImage?: string
}

export interface PresentationParseResult {
  text: string
  slideCount: number
  slides: PresentationSlide[]
  metadata: PresentationMetadata
}

export interface PresentationSlide {
  slideNumber: number
  title?: string
  text: string
}

export interface PresentationMetadata {
  title?: string
  author?: string
  lastModifiedBy?: string
  created?: Date
  modified?: Date
}

export interface RTFParseResult {
  text: string
  metadata: RTFMetadata
}

export interface RTFMetadata {
  charset?: string
  controlWordCount: number
}

export interface EPUBParseResult {
  text: string
  chapterCount: number
  chapters: EPUBChapter[]
  metadata: EPUBMetadata
}

export interface EPUBChapter {
  id: string
  href: string
  title?: string
  text: string
}

export interface EPUBMetadata {
  title?: string
  author?: string
  language?: string
  publisher?: string
  identifier?: string
}

export type ParseSummaryParser =
  | "markdown"
  | "code"
  | "json"
  | "text"
  | "pdf"
  | "word"
  | "excel"
  | "csv"
  | "html"
  | "rtf"
  | "epub"
  | "presentation"

export interface ParseSummarySegment {
  kind: "heading" | "slide" | "chapter" | "sheet" | "page" | "section" | "table" | "code-block"
  index: number
  title?: string
  level?: number
}

export type ParseQualityStatus = "complete" | "degraded" | "partial"

export interface ParseSummaryQuality {
  status: ParseQualityStatus
  reason?: string
}

export interface ParseSummaryStructure {
  segmentCount?: number
  headingCount?: number
  sectionCount?: number
  slideCount?: number
  pageCount?: number
  chapterCount?: number
  sheetCount?: number
  tableCount?: number
  imageCount?: number
  linkCount?: number
  codeBlockCount?: number
}

export interface ParseSummary {
  parser: ParseSummaryParser
  structure: ParseSummaryStructure
  segments?: ParseSummarySegment[]
  quality: ParseSummaryQuality
}

export type ParseDiagnosticSeverity = "info" | "warning" | "error"

export type ParseDiagnosticCode =
  | "parser_warning"
  | "parser_info"
  | "parse_failed"
  | "password_protected"
  | "legacy_format"
  | "empty_content"
  | "content_truncated"
  | "limit_exceeded"
  | "unsupported_feature"
  | "native_parse_fallback"
  | "sparse_text_layer"
  | "table_merges_projected"
  | "format_mismatch"

export interface ParseDiagnostic {
  code: ParseDiagnosticCode
  severity: ParseDiagnosticSeverity
  message: string
  suggestion?: string
}
