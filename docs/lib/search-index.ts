import type { createFromSource } from "fumadocs-core/search/server"

type SearchIndexOptions = NonNullable<Parameters<typeof createFromSource>[1]>

/**
 * Options for the docs search index built by `app/api/search/route.ts`.
 *
 * The static client (`fumadocs-core/search/client/orama-static`) ranks hits by
 * relevance and never asks for `sortBy`, but zbsearch builds a sort index for
 * every sortable field (content, page_id, type, url) unless told not to. On the
 * full site that sort index was 33 of 128 raw MiB and 8.5 of 25.5 gzipped MiB,
 * which pushed the compressed payload over the Cloudflare Pages 25 MiB asset
 * limit enforced by `scripts/build/prepare-docs-pages.mjs`. Turning it off
 * drops that weight without removing a single searchable word.
 */
export const searchIndexOptions = {
  sort: { enabled: false },
} satisfies SearchIndexOptions
