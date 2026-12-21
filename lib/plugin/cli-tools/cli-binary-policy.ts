/**
 * Trust policy for plugin-shipped CLI binaries (`binary.kind: "plugin-dir"`).
 *
 * Mirrors the LSP binary spawn policy
 * (`lib/plugin/vscode-shim/lsp-binary-policy.ts`) with CLI-specific audit rows
 * and WITHOUT the LSP dev-mode override.
 *
 * ## What changed, and why (v109 trust-model rebuild)
 *
 * This policy used to allow a silent spawn when `manifest.author.publicKey`
 * matched a row in `trustedPublishers` — the same self-assertion flaw as the
 * LSP path: the plugin named its own publisher key, the lookup was plain
 * string equality with zero cryptography, and the table was seeded with
 * `"placeholder:*"` strings committed to this repo. That branch is gone.
 *
 * ## Decision tree
 *
 *   1. binary outside the plugin install dir → prompt
 *   2. no approval in the `approvedBinaries` ledger (v109) for this exact
 *      `(pluginId, binaryPath)` → prompt
 *   3. approved but the file's SHA-256 differs from the approved hash, or
 *      cannot be computed → prompt
 *   4. approved, inside, hash matches → allow silently
 *
 * Anything that prompts routes through the consent broker for a one-time
 * session grant. Every decision lands in `automationAuditLog`
 * (surface: "plugin").
 */

import {
  createDefaultBinaryTrustPolicyDeps,
  evaluatePluginBinaryTrust,
  type BinaryTrustEvaluation,
  type BinaryTrustEvaluationInput,
  type BinaryTrustPolicyDeps,
} from "@/lib/plugin/security/binary-trust-policy"

export type CliBinaryEvaluationInput = BinaryTrustEvaluationInput
export type CliBinaryEvaluation = BinaryTrustEvaluation

type PolicyDeps = BinaryTrustPolicyDeps

let deps: PolicyDeps = createDefaultBinaryTrustPolicyDeps()

export function configureCliBinaryPolicy(overrides: Partial<PolicyDeps>): void {
  deps = { ...deps, ...overrides }
}

export function __resetCliBinaryPolicyForTesting(): void {
  deps = createDefaultBinaryTrustPolicyDeps()
}

/**
 * Resolve the spawn decision for one plugin-dir CLI binary.
 *
 * Takes no publisher identity claim — only facts we can verify locally, plus
 * the bytes on disk.
 */
export function evaluateCliBinary(input: CliBinaryEvaluationInput): Promise<CliBinaryEvaluation> {
  return evaluatePluginBinaryTrust(input, deps, {
    auditPrefix: "cli",
    outsideDirReason: "Binary path resolves outside the plugin install directory.",
  })
}
