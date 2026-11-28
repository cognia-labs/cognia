/**
 * Feishu cloud-doc & Wiki search using the latest Search API
 * (`POST /open-apis/search/v2/doc_wiki/search`).
 *
 * Returns real tenant URLs (`result_meta.url`) so opened search hits support
 * live preview, system-browser jump, and comment-to-source links.
 *
 * Scope required on the Feishu app: `search:docs:read`.
 */

import { parseLarkResourceUrl } from "@cognia/feishu-protocol"
import type { LarkAuthedApi } from "@/lib/auth-providers/feishu/authed-api"
import type { RemoteDocKind, RemoteDocRef } from "@/lib/docs-providers/types"

export const LARK_DOC_SEARCH_PATH = "/open-apis/search/v2/doc_wiki/search"

/** Feishu Search v2 rejects queries longer than 30 Unicode code points (99992402). */
export const LARK_SEARCH_MAX_QUERY_CHARS = 30

/** Feishu Search v2 caps `page_size` at 20. */
export const LARK_SEARCH_MAX_PAGE_SIZE = 20

/**
 * Readable document types requested from Search v2. `SLIDES`, `MINDNOTE`,
 * `FOLDER`, and `FILE` are omitted so search never offers unfetchable hits.
 */
export const LARK_SEARCH_DOCS_TYPES = ["DOC", "DOCX", "SHEET", "BITABLE"] as const

interface DocWikiSearchUnit {
  title_highlighted?: string
  entity_type?: string
  result_meta?: {
    doc_types?: string
    url?: string
    token?: string
    update_time?: number | string
  }
}

interface DocWikiSearchResponse {
  res_units?: DocWikiSearchUnit[]
  has_more?: boolean
  page_token?: string
}

const DOC_TYPE_TO_KIND: Record<string, { kind: RemoteDocKind; sourceType?: "doc" | "docx" }> = {
  DOC: { kind: "doc", sourceType: "doc" },
  DOCX: { kind: "doc", sourceType: "docx" },
  SHEET: { kind: "sheet" },
  BITABLE: { kind: "bitable" },
  WIKI: { kind: "wiki" },
}

const RESOURCE_KIND_TO_DOC_KIND: Record<
  string,
  { kind: RemoteDocKind; sourceType?: "doc" | "docx" }
> = {
  doc: { kind: "doc", sourceType: "doc" },
  docx: { kind: "doc", sourceType: "docx" },
  sheet: { kind: "sheet" },
  bitable: { kind: "bitable" },
  wiki: { kind: "wiki" },
}

export function clampLarkSearchQuery(query: string): string {
  const trimmed = query.trim()
  const codePoints = [...trimmed]
  return codePoints.length > LARK_SEARCH_MAX_QUERY_CHARS
    ? codePoints.slice(0, LARK_SEARCH_MAX_QUERY_CHARS).join("")
    : trimmed
}

function stripHighlightMarkup(raw: string | undefined): string {
  return (raw ?? "")
    .replace(/<\/?h>/gi, "")
    .replace(/<\/?em>/gi, "")
    .trim()
}

function parseTimestampMs(raw: number | string | undefined): number | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined
  const num = typeof raw === "number" ? raw : Number(raw)
  if (!Number.isFinite(num) || num <= 0) return undefined
  // Feishu returns Unix timestamps in seconds; preserve millisecond inputs if already >= 1e12.
  return num >= 1e12 ? num : num * 1000
}

export async function searchLarkDocs(
  api: LarkAuthedApi,
  query: string,
  limit: number
): Promise<RemoteDocRef[]> {
  const response = await api.post<DocWikiSearchResponse>(LARK_DOC_SEARCH_PATH, {
    query: clampLarkSearchQuery(query),
    page_size: Math.min(Math.max(1, limit), LARK_SEARCH_MAX_PAGE_SIZE),
    doc_filter: {
      doc_types: [...LARK_SEARCH_DOCS_TYPES],
    },
    wiki_filter: {},
  })

  const out: RemoteDocRef[] = []
  for (const unit of response.res_units ?? []) {
    const meta = unit.result_meta
    const rawUrl = meta?.url?.trim()
    const parsedUrl = rawUrl ? parseLarkResourceUrl(rawUrl) : null
    const entityUpper = unit.entity_type?.toUpperCase()
    const docTypeUpper = meta?.doc_types?.toUpperCase()

    const mapped =
      entityUpper === "WIKI" || parsedUrl?.kind === "wiki"
        ? { kind: "wiki" as const }
        : ((docTypeUpper ? DOC_TYPE_TO_KIND[docTypeUpper] : undefined) ??
          (parsedUrl ? RESOURCE_KIND_TO_DOC_KIND[parsedUrl.kind] : undefined))

    const token =
      parsedUrl?.token ?? (typeof meta?.token === "string" ? meta.token.trim() : undefined)
    if (!mapped || !token) continue

    const updatedAtMs = parseTimestampMs(meta?.update_time)
    const trustedUrl = parsedUrl && !parsedUrl.lowConfidence ? rawUrl : undefined
    const title = stripHighlightMarkup(unit.title_highlighted) || token

    out.push({
      providerId: "lark",
      kind: mapped.kind,
      id: token,
      ...(mapped.sourceType ? { sourceType: mapped.sourceType } : {}),
      title,
      ...(trustedUrl ? { url: trustedUrl } : {}),
      ...(updatedAtMs !== undefined ? { updatedAtMs } : {}),
    })
  }
  return out
}
