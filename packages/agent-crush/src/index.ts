/**
 * Public entry point for the Crush (Charm) external agent adapter package.
 * Re-exports the static manifest, HTTP/SSE protocol adapter, and Unix-socket bridge factory.
 */

export * from "./manifest"
export * from "./client"
export * from "./socket-bridge"
