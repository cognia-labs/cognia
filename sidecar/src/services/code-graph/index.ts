// What the engine offers outside its own directory. A packaged host stages this
// entry as `code-index/index.mjs` for the processes that search in-process.

export {
  closeCodeSearchIndexes,
  searchCode,
  type CodeSearchHit,
  type CodeSearchRequest,
  type CodeSearchResult,
} from "./code-search.ts"
export type { Coverage } from "./coverage.ts"
export { holdIndex, reportFileChanges, type IndexHold } from "./index-registry.ts"
export type { CodeIndex, IndexService, IndexStatus } from "./index-service.ts"
export type { SearchFilter } from "./store.ts"
