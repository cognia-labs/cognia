// Curated marketplace repositories offered in the GitHub sources dialog.
//
// The first-party repository `cognia-labs/cognia-plugins` is the recommended
// source (ADR-0271 §10). Its `marketplace` branch holds the catalog and the
// built packages: the default branch has only sources, which an install copies
// without building. Each cognia-plugins release publishes to that branch; until
// the first one does, a subscribed source shows "no catalog found" on its row
// and starts listing on the first sync after it.
//
// `name` is a proper noun and stays untranslated. The description is worded
// at the point of use from `kind`, so it is translated like every other
// string (`lint:i18n` does not read constants in `.ts` files).

/** Who maintains a recommended source. */
export type RecommendedMarketplaceSourceKind = "first-party"

/** A curated marketplace offered as a one-click source. */
export interface RecommendedMarketplaceSource {
  /** `owner/repo[@ref]` — parsed with the same rules as the free-form input. */
  repoRef: string
  /** Display name. A proper noun, not translated. */
  name: string
  kind: RecommendedMarketplaceSourceKind
}

export const RECOMMENDED_MARKETPLACE_SOURCES: readonly RecommendedMarketplaceSource[] = [
  {
    repoRef: "cognia-labs/cognia-plugins@marketplace",
    name: "Cognia Plugins",
    kind: "first-party",
  },
]
