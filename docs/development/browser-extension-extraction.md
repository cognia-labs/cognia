# Browser Companion repository ownership

The browser extension is maintained in [cognia-labs/cognia-browser-extension](https://github.com/cognia-labs/cognia-browser-extension), following the standalone website model. Install, develop, test, build and package it from that checkout. The product repository continues to own the Host, portable companion-client source, in-app overlay and protocol compatibility checks.

## Preserved behavior

The extraction retains the full panel, capture modes, attachments, appearance, saved prompts, pairing/device credentials, origin binding, delivery/status handling and agent runtime. It includes the current revocation fixes: urgent Stop/Take over, durable pause until explicit Resume, worker-owned permission writes, operation deadlines, safe protocol negotiation and Host authorization fences across queued sends and separate CLI processes.

The extension declares the `agent-safe-v1` profile over envelope v1 and requires overlay ABI 1. Capabilities beyond the profile are named separately in `hello.features` (`network-rules-v1`, `recording-v1`); `operationFeatures` in `packages/companion-client/src/browser-agent-protocol.json` maps their operations, and the Host refuses a capability's operations for a browser that did not name it ([ADR-0242](../content/docs/en/adr/0242-the-browser-companion-names-the-capabilities-it-adds.md)). Older peers retain capture/status; driving requires a compatible Host, a drive grant, local agent mode and site permission. Repository ownership does not change runtime identities or broaden install permissions.

## Consumer CI replaces the local workspace

`integrations/browser-companion.json` pins an immutable commit in the organization repository. The product's existing `e2e-browser-extension` job now:

1. Checks out the proposed product source and the pinned extension commit.
2. Runs `scripts/gates/check-browser-companion-contract.mjs`. It compares the portable client and the injected page scripts byte for byte against the extension's vendor snapshot. It compares the routes and commands the extension calls, read from its source, with the shapes recorded in `provenance/host-contract.json`: method, permission, approval, idempotency, request and response. It checks that the Host still sends every error code listed in the extension's `src/lib/host-error-codes.ts`. Additions the extension can ignore pass.
3. Installs, checks, builds and tests the standalone extension, including Chromium and the archive content check. The consumer is nested under `.cache/browser-companion`; its test ignores are scoped to its own root so an ancestor cache/build directory cannot hide the suite. The external check script uses `pnpm run check` explicitly to keep root binary analysis separate.

The change classifier selects the consumer lane for the pin, the contract checker and what it reads (`HOST_CONTRACT_INPUTS`), and for nothing else. The pin and `browser-agent-protocol.json` also select the Rust tests, one of which holds the Host's socket to that file.

The consumer job needs no product Jest artifacts. If product planning fails or is skipped, it conservatively runs the independent checks; workflow cancellation still stops it. A failed planner continues to fail product CI.

For a local check, use an explicit checkout:

```sh
node scripts/gates/check-browser-companion-contract.mjs --extension-root /path/to/cognia-browser-extension
```

When the check names a difference, adapt and test the extension, refresh its vendor files, record the new shapes and then update the pin here:

```sh
node scripts/gates/check-browser-companion-contract.mjs --extension-root /path/to/cognia-browser-extension --write
```

The record names the commit it was made from, so `--write` refuses inputs that differ from it; use a clean checkout. The check does not establish real-Host E2E behavior. Normal extension install/build/test never reads the product checkout or fetches product source. The source snapshot records the product revision, dirty source state and SHA-256 of every imported file; uncommitted hardening is identified rather than attributed to an unrelated published revision.

The archive is created before Chromium tests and compared to that same build afterward. Releases include project/dependency notices and exact-source links. Publication resolves the full tag ref, recovers interrupted drafts and preserves published bytes; differing bytes require a new version.

## Upgrade and rollback

Keep existing browser storage keys, IndexedDB key slots, optional permissions and pairing routes. For unpacked extensions, retain the installation directory and reload: its absolute path determines Chrome's ID. Moving it requires pairing again. Store publishing must keep the existing listing and signing identity; GitHub repository creation does not publish to the stores.

Rollback uses the previous tested archive and immutable consumer pin. Do not restore legacy permissive driving to make versions appear compatible. The fallback remains capture/status-only when safety negotiation fails. Already-dispatched Chrome calls cannot be rolled back.

## Verification and remaining release acceptance

See the [extraction evidence ledger](../evidence/2026-10-23-browser-extension-extraction.md) and the standalone repository's migration report for actual commands and results. Chromium uses real production extension code with a deterministic Host; Rust tests cover actual Host socket and cross-process authorization boundaries separately. Native browser permission bubbles, packaged Host plus installed extension, store identity upgrades and real Edge remain explicit release acceptance items.

The removal is prepared on an isolated `codex/` branch. The shared dirty `dev` checkout is preserved; the migration PR does not include unrelated local work.
