/**
 * LSP binary spawn policy.
 *
 * VS Code extensions can ship language-server binaries (`rust-analyzer`,
 * `eslint-lsp`, `pylsp`, etc.) and spawn them via `child_process`. cognia
 * gates every such spawn through this module to avoid running arbitrary
 * executables that the user did not actively trust.
 *
 * ## What changed, and why (v109 trust-model rebuild)
 *
 * This policy used to allow a prompt-free spawn when the plugin's manifest
 * declared a `publisherKeyFingerprint` that matched a row in
 * `trustedPublishers`. That was not a trust check. The fingerprint was
 * **asserted by the extension about itself**, matched by **plain string
 * equality with zero cryptography**, against a table seeded with
 * `"placeholder:*"` strings **committed to this repo**. Any hostile `.vsix`
 * could declare `"placeholder:microsoft.vscode"` and spawn its own bundled
 * binary silently. No proof of possession existed anywhere in the chain.
 *
 * The self-asserted-fingerprint branch is gone. It is not weakened, gated, or
 * kept behind a flag — a claim a plugin makes about itself can never be
 * evidence about that plugin, so there is nothing here to salvage.
 *
 * ## Decision tree
 *
 *   1. Binary **outside** the plugin's install directory → prompt. Always.
 *      A path that escaped the install dir means a tampered install or a
 *      globally-resolved binary; neither is covered by an approval.
 *   2. Binary inside, but **no approval** in the `approvedBinaries` ledger for
 *      this exact `(pluginId, binaryPath)` → prompt.
 *   3. Binary inside and approved, but the file's **SHA-256 differs** from the
 *      approved hash (or cannot be computed) → prompt. The bytes changed since
 *      consent — an update, a swap, or tampering. Identical from here.
 *   4. Binary inside, approved, hash matches → allow, no prompt.
 *   5. Theme-only / data-only extensions never reach this code path; the
 *      caller is responsible for that gate.
 *
 * The consequence is deliberate: **every** bundled binary prompts on first
 * execution. With no honest way to establish publisher identity (see
 * `lib/db/seed/trusted-publishers.ts`), that is the only default we can state
 * truthfully.
 *
 * `isUnsignedLspAllowed` (Settings → Developer, dev builds only) still relaxes
 * a prompt into allow+prompt, and every decision is still logged to
 * `automationAuditLog` (schema v28) so the user has a complete history of
 * which extensions ran which binaries.
 *
 * The policy module is pure TypeScript: it reads from Dexie and writes audit
 * rows, but it has no Tauri dependency. `lsp-registry.ts` calls it before
 * starting a language server a plugin declares. A server an extension starts
 * itself (`vscode-languageclient`) is the extension's own `child_process`,
 * gated by its `process:spawn` permission instead.
 */

import { getDb } from "@/lib/db/schema"
import {
  createDefaultBinaryTrustPolicyDeps,
  evaluatePluginBinaryTrust,
  type BinaryTrustEvaluation,
  type BinaryTrustEvaluationInput,
  type BinaryTrustPolicyDeps,
} from "@/lib/plugin/security/binary-trust-policy"

export type LspBinaryEvaluationInput = BinaryTrustEvaluationInput
export type LspBinaryEvaluation = BinaryTrustEvaluation

interface PolicyDeps extends BinaryTrustPolicyDeps {
  /**
   * Returns `true` when the user has opted-in to "allow unsigned LSP
   * binaries with one-time consent" in Settings → Developer. Production
   * builds always return `false`; dev builds consult the settings store.
   *
   * Default implementation reads `settings.lsp.unsignedAllowed` from the
   * settings singleton. Tests override this with a synchronous boolean.
   */
  isUnsignedLspAllowed: () => Promise<boolean>
}

async function defaultIsUnsignedLspAllowed(): Promise<boolean> {
  // Production builds hide the toggle entirely — short-circuit so the
  // settings store import never even loads in a release bundle.
  if (typeof process !== "undefined" && process.env.NODE_ENV === "production") return false
  try {
    const settings = await getDb().settings.get("singleton")
    // `lsp.unsignedAllowed` is the field Settings → Language Servers writes.
    return Boolean(settings?.lsp?.unsignedAllowed)
  } catch {
    return false
  }
}

function defaultDeps(): PolicyDeps {
  return {
    ...createDefaultBinaryTrustPolicyDeps(),
    isUnsignedLspAllowed: defaultIsUnsignedLspAllowed,
  }
}

let deps: PolicyDeps = defaultDeps()

export function configureLspBinaryPolicy(overrides: Partial<PolicyDeps>): void {
  deps = { ...deps, ...overrides }
}

export function __resetLspBinaryPolicyForTesting(): void {
  deps = defaultDeps()
}

/**
 * Resolve the spawn decision for one LSP binary.
 *
 * Note what this function does NOT accept: any publisher identity claim. The
 * input carries only facts we can verify ourselves — which plugin, which path,
 * which install dir — and the bytes on disk do the rest.
 */
export function evaluateLspBinary(input: LspBinaryEvaluationInput): Promise<LspBinaryEvaluation> {
  return evaluatePluginBinaryTrust(input, deps, {
    auditPrefix: "lsp",
    outsideDirReason:
      "Binary path resolves outside the plugin install directory; explicit user consent required.",
    devOverride: {
      isAllowed: () => deps.isUnsignedLspAllowed(),
      reasonPrefix: "Dev-mode override (settings.lsp.unsignedAllowed).",
    },
  })
}
