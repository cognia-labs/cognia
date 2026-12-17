/**
 * Browser-safe re-export of `HostNotFoundError` for `instanceof` checks.
 *
 * Kept separate from `host.ts` (which imports `node:child_process` to spawn
 * the agent binary) so browser bundles can match the error without pulling in
 * Node-only process dependencies. The single class definition lives in
 * `errors.ts` to preserve `instanceof` identity and `CogniaError` inheritance.
 */
export { HostNotFoundError } from "./errors"
