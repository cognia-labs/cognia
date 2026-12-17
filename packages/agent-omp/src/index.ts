/**
 * Public entry point for the Oh My Pi (OMP) external agent protocol package.
 * Re-exports manifest declarations, config/path helpers, JSONL wire codecs, RPC peer/client,
 * event mappers, native guard factory, and session operation adapters.
 */

export * from "./manifest"
export * from "./config"
export * from "./history"
export * from "./wire"
export * from "./rpc-peer"
export * from "./rpc-events"
export * from "./session-client"
export * from "./native-guard"
export * from "./host-requests"
export * from "./rpc-client"
export * from "./session-operations"
