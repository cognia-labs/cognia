/**
 * The `deep_research` agent tool — the primary, streaming entry point. The
 * model calls it; `reportProgress` streams step cards into the chat and the
 * returned object renders as the result. Heavy lifting runs entirely in-plugin
 * over the host's public web + model APIs.
 */
import {
  definePluginTool,
  defineTool,
  type PluginContext,
  type PluginToolContext,
} from "@cognia/plugin-sdk"

import { persistReport } from "./artifacts"
import { readEngineConfig } from "./config"
import { runDeepSearch } from "./engine/deepsearch"
import { runDeepResearch } from "./engine/deepresearch"
import { classifyResearchError } from "./errors"
import { errorText } from "./render"
import { buildEngineDeps } from "./runtime"
import { normalizeUrl } from "./lib/url"
import type { DeepSearchConfig, ResearchMode, EngineDeps } from "./types"

export type ResearchDepth = "quick" | "standard" | "deep"

export interface ResearchToolArgs {
  query?: string
  mode?: ResearchMode
  depth?: ResearchDepth
  questions?: string[]
  sourceDomains?: string[]
}

const DEPTH_PRESETS: Record<ResearchDepth, Partial<DeepSearchConfig>> = {
  quick: { maxSteps: 8, tokenBudget: 40_000, readTopK: 2, searchResultsPerQuery: 5 },
  standard: {},
  deep: { maxSteps: 36, tokenBudget: 200_000, readTopK: 4, searchResultsPerQuery: 8 },
}

export function resolveConfig(
  base: Partial<DeepSearchConfig>,
  depth?: ResearchDepth
): Partial<DeepSearchConfig> {
  // Explicit per-plugin config wins over the depth preset.
  return { ...DEPTH_PRESETS[depth ?? "standard"], ...base }
}

/**
 * A research loop runs many model calls and page reads; the default 30 s
 * tool budget would cut every standard-depth run off mid-loop.
 */
export const DEEP_RESEARCH_TIMEOUT_MS = 300_000

/** The declarative definition, also mirrored in `plugin.json` for discovery. */
export const DEEP_RESEARCH_TOOL = defineTool({
  name: "deep_research",
  timeoutMs: DEEP_RESEARCH_TIMEOUT_MS,
  description:
    "Run an autonomous web research loop (search → read → reason → cited answer) " +
    "for a multi-hop or knowledge-intensive question. mode='search' returns a " +
    "grounded cited answer; mode='report' returns a multi-section cited report. " +
    "Use for questions that need current web evidence.",
  parametersSchema: {
    type: "object",
    properties: {
      query: { type: "string", description: "The research question or report topic." },
      mode: {
        type: "string",
        enum: ["search", "report"],
        description: "'search' for a cited answer (default), 'report' for a multi-section report.",
      },
      questions: {
        type: "array",
        items: {
          type: "string",
        },
        minItems: 1,
        description:
          "Approved section questions for report mode, in order. Skip automatic replanning.",
      },
      sourceDomains: {
        type: "array",
        items: {
          type: "string",
        },
        minItems: 1,
        description:
          "Restrict evidence to these domains and their subdomains. Searches still use the configured web provider.",
      },
      depth: {
        type: "string",
        enum: ["quick", "standard", "deep"],
        description: "How exhaustively to research (default: standard).",
      },
    },
    required: ["query"],
  },
})

export function registerDeepResearchTool(ctx: PluginContext): void {
  ctx.agent.registerTool(
    definePluginTool({
      name: DEEP_RESEARCH_TOOL.name,
      definition: DEEP_RESEARCH_TOOL,
      execute: (args, toolCtx) => runResearchTool(ctx, (args ?? {}) as ResearchToolArgs, toolCtx),
    })
  )
}

/** Restrict the evidence entering the engine, including its initial scout. */
function scopedSources(deps: EngineDeps, domains: string[]): EngineDeps {
  const allowed = (url: string) => {
    const host = URL.parse(url)?.hostname.toLowerCase()
    return host && domains.some((domain) => host === domain || host.endsWith("." + domain))
  }
  return {
    ...deps,
    search: async (query, limit) =>
      (await deps.search(query, limit)).filter((hit) => allowed(hit.url)),
    read: async (url, hit) => {
      if (!allowed(url)) throw new Error("Page outside the agreed source domains")
      return deps.read(url, hit)
    },
  }
}

export async function runResearchTool(
  ctx: PluginContext,
  args: ResearchToolArgs,
  toolCtx?: PluginToolContext
): Promise<unknown> {
  const query = (args.query ?? "").trim()
  if (!query) return { ok: false as const, error: "query is required" }

  const { questions, sourceDomains } = args
  if (
    questions !== undefined &&
    (args.mode !== "report" ||
      !Array.isArray(questions) ||
      !questions.length ||
      questions.some((q) => typeof q !== "string" || !q.trim()))
  )
    return { ok: false, error: "Provide non-empty section questions in report mode." }
  if (
    sourceDomains !== undefined &&
    (!Array.isArray(sourceDomains) ||
      !sourceDomains.length ||
      sourceDomains.some(
        (d) =>
          typeof d !== "string" ||
          !d.trim() ||
          URL.parse("https://" + d)?.hostname !== d.toLowerCase()
      ))
  )
    return { ok: false, error: "Provide bare source domains, such as example.org." }
  const engine = buildEngineDeps(ctx, {
    ...(toolCtx?.reportProgress ? { reportProgress: toolCtx.reportProgress } : {}),
    ...(toolCtx?.signal ? { signal: toolCtx.signal } : {}),
    // The tool call's own session + message — the host routes model and web
    // calls with them, and on a multi-session host there is nothing ambient
    // to fall back on.
    ...(toolCtx?.sessionId ? { sessionId: toolCtx.sessionId } : {}),
    ...(toolCtx?.messageId ? { messageId: toolCtx.messageId } : {}),
  })
  const deps = sourceDomains
    ? scopedSources(
        engine,
        sourceDomains.map((d) => d.toLowerCase())
      )
    : engine
  const config = resolveConfig(readEngineConfig(ctx), args.depth)

  try {
    if (args.mode === "report") {
      const approved = questions && {
        title: query,
        sections: questions.map((q) => ({ heading: q.trim(), question: q.trim() })),
      }
      const report = await runDeepResearch(query, deps, config, approved)
      const sourceIds = new Map(report.citations.map((c, i) => [normalizeUrl(c.url), i + 1]))
      // A finished report is a document: keep a versioned, exportable copy in
      // the workspace. Best-effort — a host without artifact support still
      // gets the report inline. A cancelled run produced no real document, so
      // there is nothing worth filing.
      const artifactId =
        toolCtx?.signal?.aborted || report.sections.length === 0
          ? undefined
          : await persistReport(ctx, report, {
              ...(toolCtx?.sessionId ? { sessionId: toolCtx.sessionId } : {}),
              ...(toolCtx?.messageId ? { messageId: toolCtx.messageId } : {}),
            })
      return {
        ok: true as const,
        mode: "report" as const,
        title: report.title,
        report: report.report,
        citations: report.citations,
        sections: report.sections.length,
        plannedSections: report.outline.sections.length,
        // Which sections were forced/aborted — the caller cannot see inside
        // `report`, and "5 sections" alone hides that two are stubs.
        // mapLimit starts a contiguous prefix in outline order. Preserve
        // position even if two approved questions have identical wording.
        unstartedSections: report.outline.sections.slice(report.sections.length).map((s, i) => ({
          sectionId: report.sections.length + i + 1,
          heading: s.heading,
          question: s.question,
          reason: toolCtx?.signal?.aborted ? "cancelled" : "token-budget",
        })),
        sectionDetails: report.sections.map((s, i) => ({
          sectionId: i + 1,
          heading: s.heading,
          question: s.question,
          sourceIds: s.citations
            .map((c) => sourceIds.get(normalizeUrl(c.url)))
            .filter((id) => id !== undefined),
          gaveUp: s.gaveUp,
          steps: s.steps,
          ...(s.aborted ? { aborted: true as const } : {}),
        })),
        gaveUp: report.gaveUp,
        tokens: report.usage.totalTokens,
        ...(artifactId ? { artifactId } : {}),
      }
    }

    const result = await runDeepSearch(query, deps, config)
    return {
      ok: true as const,
      mode: "search" as const,
      answer: result.answer,
      citations: result.citations,
      gaveUp: result.gaveUp,
      ...(result.aborted ? { aborted: true as const } : {}),
      steps: result.steps.length,
      // The move-by-move trace — an orchestrating agent that wonders why a
      // source was missed can see exactly what the loop did.
      trace: result.steps,
      tokens: result.usage.totalTokens,
    }
  } catch (err) {
    // A cancellation is not a failure — report it as such instead of letting
    // an AbortError message masquerade as a research error.
    if (toolCtx?.signal?.aborted || (err instanceof Error && err.name === "AbortError")) {
      return { ok: false as const, aborted: true as const, error: "Deep Research was cancelled." }
    }
    // Classified rather than raw: the model reads this string, and "no search
    // provider configured" is actionable where a stack-shaped message is not.
    const detail = err instanceof Error ? err.message : String(err)
    return { ok: false as const, error: errorText(classifyResearchError(err), detail) }
  }
}
