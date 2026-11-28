/**
 * @cognia/hooks-kernel — the settings-hook kernel the sidecar (Claude SDK and
 * AI SDK runtimes) and the CLI share (ADR-0040, 2026-11-24 amendment, D11).
 *
 * What a runner supplies is only what varies by rail: which handler kinds it
 * can run beyond `command` and `http` (the sidecar's plugin and model hooks),
 * how an entry's policy follows from its source, and where audits go. The
 * outbound gate is the kernel's own, so no runner can post a raw payload.
 *
 * The Rust runner is a port pinned by `hooks/matcher-conformance.json`,
 * `hooks/failure-contract-conformance.json` and `hooks/entry-id-conformance.json`.
 */
export * from "./types"
export * from "./events"
export * from "./matcher"
export * from "./decision"
export * from "./failure"
export * from "./command"
export * from "./outbound"
export * from "./http"
export * from "./run-groups"
export * from "./layers"
export * from "./tool-feedback"
export * from "./tool-kind"
export * from "./entry-audit"
