/**
 * `/search <text>` — scrollback search over the committed transcript cells.
 *
 * The Ink `<Static>` transcript can't be scrolled in place, so search is a
 * "find + peek": the pure {@link findInCells} matcher (in `format/`) runs over
 * `ctx.state.cells`, and the hits are rendered into the scrollable document
 * pager. Pure handler — no App/overlay-kind changes — so it unit-tests under the
 * `.ts` coverage gate.
 *
 * The pager lists one page of hits. A one-letter query over a transcript of
 * folded tool output matches millions of lines; the count stays exact, but
 * only the first {@link SEARCH_DOCUMENT_LIMIT} excerpts are built.
 */
import { createCliTranslator, type CliLocale } from "../i18n"
import { findInCells, type SearchHit } from "../format/scrollback-search"
import type { CommandDescriptor, CommandEffect, CommandContext } from "./types"

/** Hits listed in the `/search` pager; the rest are counted, not listed. */
export const SEARCH_DOCUMENT_LIMIT = 500

/** Render literal excerpts and source locations for the pager. `total` is the
 * full match count when `hits` is only its first page. */
export function buildSearchDocument(
  query: string,
  hits: readonly SearchHit[],
  locale?: CliLocale,
  total = hits.length
): string {
  const t = createCliTranslator(locale, "cliUiCommands")
  const lines = [
    t("searchTitle", { query }),
    "",
    t(total === 1 ? "searchMatch" : "searchMatches", { count: total }),
    "",
  ]
  if (hits.length < total) {
    lines.push(t("searchTruncated", { shown: hits.length, count: total }), "")
  }
  for (const hit of hits) {
    lines.push(
      `${t(`searchKind_${hit.kind}`)} · ${t("searchLocation", { id: hit.cellId, line: hit.lineIndex + 1 })}`,
      hit.excerpt,
      ""
    )
  }
  return lines.join("\n")
}

/** Pure `/search` handler. */
export function searchHandler(ctx: CommandContext): CommandEffect {
  const t = createCliTranslator(ctx.config.locale, "cliUiCommands")
  const query = ctx.args.trim()
  if (!query) {
    return {
      kind: "openForm",
      form: {
        title: t("searchForm"),
        commandName: "search",
        specs: [
          {
            name: "query",
            label: t("searchQuery"),
            type: "string",
            required: true,
            style: "positional",
          },
        ],
      },
    }
  }
  const matches = findInCells(ctx.state.cells, query)
  if (matches.total === 0) {
    return { kind: "notice", message: t("searchNoMatches", { query }) }
  }
  return {
    kind: "openOverlay",
    overlay: {
      kind: "document",
      title: `${t("searchTitle", { query })} (${matches.total})`,
      body: buildSearchDocument(
        query,
        matches.slice(0, SEARCH_DOCUMENT_LIMIT),
        ctx.config.locale,
        matches.total
      ),
      format: "text",
    },
  }
}

export const SEARCH_COMMANDS: CommandDescriptor[] = [
  {
    name: "search",
    aliases: ["find"],
    description: "search the transcript and open matches in the pager",
    category: "system",
    argumentHint: "<text>",
    handler: searchHandler,
  },
]
