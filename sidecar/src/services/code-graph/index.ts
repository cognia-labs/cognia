// What this service offers to the processes that search in-process. A packaged host
// stages this entry as `code-index/index.mjs`. The index itself is a package of its
// own, `packages/code-index` (ADR-0282).

export {
  closeCodeSearchIndexes,
  searchCode,
  type CodeSearchHit,
  type CodeSearchRequest,
  type CodeSearchResult,
} from "./code-search.ts"
export { holdIndex, reportFileChanges, type IndexHold } from "./index-registry.ts"
export type { CodeIndex, Coverage, IndexStatus, SearchFilter } from "@cognia/code-index"
