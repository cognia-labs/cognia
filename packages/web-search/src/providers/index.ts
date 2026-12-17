/**
 * Active search provider adapters barrel.
 *
 * Notes:
 * - `bing` was retired by Microsoft on 2025-08-11 and its dead HTTP client has
 *   been removed; `"bing"` stays in `SEARCH_PROVIDERS` lifecycle metadata so
 *   persisted settings rows remain typed and cleanly rejected.
 * - `playwright-scraper` is intentionally omitted (Node-only runtime).
 */

export * from "./tavily"
export * from "./perplexity"
export * from "./exa"
export * from "./searchapi"
export * from "./serpapi"
export * from "./serper"
export * from "./google"
export * from "./google-ai"
export * from "./brave"
export * from "./deepseek"
export * from "./tinyfish"
export * from "./searxng"
