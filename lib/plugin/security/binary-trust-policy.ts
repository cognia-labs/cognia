/**
 * Shared local trust policy for plugin-shipped native binaries (CLI tools and
 * VS Code extension language servers).
 *
 * Single source of truth for the v109 trust-model decision tree:
 *   1. binary outside the plugin install dir -> prompt
 *   2. no approval in `approvedBinaries` for `(pluginId, binaryPath)` -> prompt
 *   3. SHA-256 differs from approved hash, or cannot be computed -> prompt
 *   4. approved, inside, hash matches -> allow silently
 *
 * Callers supply their own `auditPrefix` (`"cli"` / `"lsp"`), outside-dir
 * reason copy, and optional dev-mode override hook (LSP only).
 */

import { getDb, type ApprovedBinaryRow, type AutomationAuditLogRow } from "@/lib/db/schema"

export interface BinaryTrustEvaluationInput {
  pluginId: string
  /** Absolute path of the binary the plugin wants to spawn. */
  binaryPath: string
  /** Absolute plugin install directory. */
  pluginPath: string
}

export interface BinaryTrustEvaluation {
  allowed: boolean
  requiresPrompt: boolean
  reason: string
}

export interface BinaryTrustPolicyDeps {
  findApprovedBinary: (
    pluginId: string,
    binaryPath: string
  ) => Promise<ApprovedBinaryRow | undefined>
  hashBinary: (binaryPath: string) => Promise<string | null>
  appendAudit: (row: AutomationAuditLogRow) => Promise<void>
  now: () => number
}

export interface BinaryTrustEvaluationOptions {
  auditPrefix: "cli" | "lsp"
  outsideDirReason: string
  devOverride?: {
    isAllowed: () => Promise<boolean>
    reasonPrefix: string
  }
}

export function createDefaultBinaryTrustPolicyDeps(): BinaryTrustPolicyDeps {
  return {
    findApprovedBinary: async (pluginId, binaryPath) => {
      const { findApprovedBinary } = await import("@/lib/db/approved-binaries")
      return findApprovedBinary(pluginId, binaryPath)
    },
    hashBinary: async (binaryPath) => {
      const { hashBinaryFile } = await import("@/lib/plugin/security/binary-hash")
      return hashBinaryFile(binaryPath)
    },
    appendAudit: async (row) => {
      await getDb().automationAuditLog.add(row)
    },
    now: () => Date.now(),
  }
}

function normalisePath(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/g, "").toLowerCase()
}

export function isBinaryInsidePluginDir(binaryPath: string, pluginPath: string): boolean {
  const child = normalisePath(binaryPath)
  const parent = normalisePath(pluginPath)
  if (child === parent) return false
  return child.startsWith(parent + "/")
}

function makeAuditId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
}

export async function evaluatePluginBinaryTrust(
  input: BinaryTrustEvaluationInput,
  deps: BinaryTrustPolicyDeps,
  options: BinaryTrustEvaluationOptions
): Promise<BinaryTrustEvaluation> {
  let decision: BinaryTrustEvaluation

  if (!isBinaryInsidePluginDir(input.binaryPath, input.pluginPath)) {
    decision = {
      allowed: false,
      requiresPrompt: true,
      reason: options.outsideDirReason,
    }
  } else {
    const approval = await deps.findApprovedBinary(input.pluginId, input.binaryPath)
    if (!approval) {
      decision = {
        allowed: false,
        requiresPrompt: true,
        reason: "No recorded user approval for this binary; explicit user consent required.",
      }
    } else {
      const actual = await deps.hashBinary(input.binaryPath)
      if (!actual) {
        decision = {
          allowed: false,
          requiresPrompt: true,
          reason:
            "Binary could not be read or hashed; its identity cannot be confirmed against the approval.",
        }
      } else if (actual !== approval.sha256) {
        decision = {
          allowed: false,
          requiresPrompt: true,
          reason: `Binary contents changed since it was approved (approved ${approval.sha256}, found ${actual}); re-approval required.`,
        }
      } else {
        decision = {
          allowed: true,
          requiresPrompt: false,
          reason: `User approved this exact binary (sha256 ${approval.sha256}) and it is inside the plugin install directory.`,
        }
      }
    }
  }

  if (!decision.allowed && decision.requiresPrompt && options.devOverride) {
    try {
      const dev = await options.devOverride.isAllowed()
      if (dev) {
        decision = {
          allowed: true,
          requiresPrompt: true,
          reason: `${options.devOverride.reasonPrefix} Original reason: ${decision.reason}`,
        }
      }
    } catch {
      // Failure to read the toggle is treated as "off" — never relax the gate.
    }
  }

  await deps
    .appendAudit({
      id: makeAuditId(options.auditPrefix),
      ts: deps.now(),
      surface: "plugin",
      pluginId: input.pluginId,
      command: input.binaryPath,
      processName: input.binaryPath.split(/[\\/]/).pop() ?? null,
      windowTitle: null,
      decision: decision.allowed ? "allow" : "consent",
      reason: decision.reason,
      durationMs: 0,
      error: null,
    })
    .catch(() => {
      // Audit logging is best-effort; never block a decision.
    })

  return decision
}
