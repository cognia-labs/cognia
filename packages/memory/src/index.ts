/**
 * @cognia/memory — the framework-agnostic long-term memory core.
 *
 * Every module here is dependency-injected: DB, LLM, settings, and the vector
 * backend are supplied by the caller through the deps interfaces, so this
 * package has ZERO `@/` app imports. The app-side composition roots under
 * `lib/memory/` construct those deps and call in here.
 *
 * Public entries, and the only ones: this one (the engine plus what the
 * management surfaces share), `/types`, `/retrieve`, `/write`, `/lifecycle` and
 * `/eval`. `scripts/gates/check-package-boundaries.mjs` rejects deeper paths.
 */

export * from "./engine"
export * from "./control-plane/policy"
export * from "./history-filter"
export * from "./api/wire"
