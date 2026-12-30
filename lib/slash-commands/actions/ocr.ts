/**
 * `/ocr` slash command handler.
 *
 * Surface:
 *   /ocr <file path> (or `attachment:<id>` with an attachment resolver)
 *     [--provider auto|<provider-id>] [--lang en,zh] [--pages 1-3]
 *     [--format markdown|text|blocks]
 *
 * Returns a system Markdown blob containing the extracted text — the slash
 * dispatcher pushes this into the chat as a system message. When the user
 * passes `--into composer` (default), the dispatcher also writes the result
 * into the composer draft for review.
 */

import type { ExtractDeps } from "@cognia/ocr"
import { documentConfidence } from "@cognia/ocr/confidence"
import { OcrError } from "@cognia/ocr/errors"
import {
  type OcrInput,
  type OcrOutputFormat,
  type OcrResult,
} from "@cognia/plugin-contract/types/ocr/index"
import type {
  OcrSourceRef,
  SlashOcrResult,
} from "@cognia/plugin-contract/lib/slash-commands/actions/ocr"
export type {
  OcrSourceRef,
  SlashOcrResult,
} from "@cognia/plugin-contract/lib/slash-commands/actions/ocr"

/**
 * gap4 — custom chat message part emitted by `/ocr` (and the `ocr.extract`
 * tool) so the recognized text renders as a rich, selectable card instead of a
 * plain markdown bubble. Rendered by `plugins/ocr/src/ocr-result-card.tsx`,
 * registered through the plugin message-part registry.
 */
export interface OcrResultPart {
  type: "ocr-result"
  providerId: string
  languages: string[]
  text: string
  markdown: string
  durationMs: number
  cached: boolean
  /** Mean block confidence (0..1), or null when the provider reports none. */
  confidence: number | null
  sourceRef?: OcrSourceRef
}

/** Project an OcrResult into the persisted `ocr-result` chat part. */
export function buildOcrResultPart(result: OcrResult, sourceRef?: OcrSourceRef): OcrResultPart {
  return {
    type: "ocr-result",
    providerId: result.providerId,
    languages: result.languages,
    text: result.combinedText,
    markdown: result.combinedMarkdown,
    durationMs: result.durationMs,
    cached: result.cached,
    confidence: documentConfidence(result.document),
    ...(sourceRef ? { sourceRef } : {}),
  }
}

export interface SlashOcrInput {
  /** Raw argv after the `/ocr ` prefix. */
  argv: string
  signal?: AbortSignal
  /** Resolved at the call site — composer, registry, settings, platform. */
  deps: ExtractDeps
  /** Enables the explicit `attachment:<id>` source. */
  attachmentResolver?: ExtractDeps["attachmentResolver"]
  /** File-path resolver — required when callers pass a `/path/to/file` arg. */
  filePathResolver?: ExtractDeps["filePathResolver"]
  /**
   * The extraction entry: the `ocr` port's `extract` (ADR-0250 §14), which
   * meters what the provider billed. Tests inject a stub.
   */
  extract: (input: OcrInput, deps: ExtractDeps) => Promise<OcrResult>
}

interface ParsedArgs {
  source: { kind: "attachment-id"; attachmentId: string } | { kind: "file-path"; path: string }
  provider?: string
  languages?: string[]
  pageRange?: string
  format?: OcrOutputFormat
  into: "composer" | "system"
}

export function parseOcrArgs(
  argv: string,
  attachmentResolver?: ExtractDeps["attachmentResolver"]
): ParsedArgs {
  const tokens = tokenize(argv)
  if (tokens.length === 0) {
    const arg = attachmentResolver ? "file path or attachment:id" : "file path"
    throw new Error(`Missing argument. Usage: /ocr <${arg}>`)
  }
  const sourceArg = tokens[0]!
  let source: ParsedArgs["source"]
  if (sourceArg.startsWith("attachment:")) {
    if (!attachmentResolver) throw new Error("Attachments are unavailable here. Use a file path.")
    const attachmentId = sourceArg.slice("attachment:".length).trim()
    if (!attachmentId) throw new Error("Missing attachment id.")
    source = { kind: "attachment-id", attachmentId }
  } else {
    source = { kind: "file-path", path: sourceArg }
  }

  const out: ParsedArgs = { source, into: "composer" }
  let i = 1
  while (i < tokens.length) {
    const flag = tokens[i]!
    const value = tokens[i + 1]
    switch (flag) {
      case "--provider":
      case "-p":
        if (!value) throw new Error("--provider requires a value")
        out.provider = value
        i += 2
        break
      case "--lang":
      case "-l":
        if (!value) throw new Error("--lang requires a value")
        out.languages = value
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
        i += 2
        break
      case "--pages":
        if (!value) throw new Error("--pages requires a value")
        out.pageRange = value
        i += 2
        break
      case "--format":
      case "-f":
        if (value !== "markdown" && value !== "text" && value !== "blocks") {
          throw new Error("--format must be markdown, text, or blocks")
        }
        out.format = value
        i += 2
        break
      case "--into":
        if (value !== "composer" && value !== "system") {
          throw new Error("--into must be composer or system")
        }
        out.into = value
        i += 2
        break
      default:
        throw new Error(`Unknown flag: ${flag}`)
    }
  }
  return out
}

export async function handleOcrSlashCommand(input: SlashOcrInput): Promise<SlashOcrResult> {
  const deps: ExtractDeps = {
    ...input.deps,
    attachmentResolver: input.attachmentResolver ?? input.deps.attachmentResolver,
    filePathResolver: input.filePathResolver ?? input.deps.filePathResolver,
  }
  let parsed: ParsedArgs
  try {
    parsed = parseOcrArgs(input.argv, deps.attachmentResolver)
  } catch (err) {
    return {
      system: err instanceof Error ? err.message : String(err),
      errorCode: "invalid_input",
    }
  }
  const format = parsed.format ?? deps.settings.defaultFormat
  const ocrInput: OcrInput = {
    source: parsed.source,
    providerId: parsed.provider === "auto" ? undefined : parsed.provider,
    languages: parsed.languages,
    pageRange: parsed.pageRange,
    format,
    signal: input.signal,
  }
  try {
    const result = await input.extract(ocrInput, deps)
    const content =
      format === "text"
        ? result.combinedText
        : format === "blocks"
          ? JSON.stringify(
              result.pages.map((page) => ({
                pageNumber: page.pageNumber,
                blocks: page.blocks?.length
                  ? page.blocks
                  : page.text
                    ? [{ text: page.text, kind: "paragraph" }]
                    : [],
              })),
              null,
              2
            )
          : result.combinedMarkdown
    const body = renderResultMarkdown(result, content, format)
    const sourceRef: OcrSourceRef =
      parsed.source.kind === "attachment-id"
        ? { kind: "attachment-id", value: parsed.source.attachmentId }
        : { kind: "file-path", value: parsed.source.path }
    return {
      system: body,
      composerText: parsed.into === "composer" ? content : undefined,
      format,
      result,
      sourceRef,
    }
  } catch (err) {
    if (err instanceof OcrError) {
      return { system: `OCR failed (${err.code}): ${err.message}`, errorCode: err.code }
    }
    return {
      system: `OCR failed: ${err instanceof Error ? err.message : String(err)}`,
      errorCode: "provider_failed",
    }
  }
}

function renderResultMarkdown(result: OcrResult, content: string, format: OcrOutputFormat): string {
  const header = `**OCR via ${result.providerId}** (${result.languages.join(", ") || "auto"}, ${result.durationMs}ms${
    result.cached ? ", cached" : ""
  })`
  if (format === "markdown") return `${header}\n\n${content}`
  // Preserve literal text and keep OCR strings from breaking out of the fence.
  const backticks = content.match(/`+/g) ?? []
  const fence = "`".repeat(backticks.reduce((length, run) => Math.max(length, run.length + 1), 3))
  return `${header}\n\n${fence}${format === "blocks" ? "json" : "text"}\n${content}\n${fence}`
}

function tokenize(argv: string): string[] {
  // Honour quoted strings so file paths with spaces survive.
  const out: string[] = []
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g
  let match: RegExpExecArray | null
  while ((match = re.exec(argv)) !== null) {
    out.push(match[1] ?? match[2] ?? match[3] ?? "")
  }
  return out.filter((s) => s.length > 0)
}
