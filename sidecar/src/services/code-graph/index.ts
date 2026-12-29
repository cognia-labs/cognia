// What the engine offers outside its own directory. A packaged host stages this
// entry as `code-index/index.mjs` for the processes that search in-process.

export {
  closeCodeSearchIndexes,
  searchCode,
  type CodeSearchHit,
  type CodeSearchRequest,
  type CodeSearchResult,
} from "./code-search.ts"
export { holdIndex, type IndexHold } from "./index-registry.ts"
export type { CodeGraphIndex, IndexService, IndexStatus } from "./index-service.ts"
