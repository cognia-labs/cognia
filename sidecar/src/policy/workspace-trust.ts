// Restricted Mode, decided by the Host at each tool call (ADR-0040, 2026-11-24
// amendment, D07–D09, T01, T03).
//
// The Host keeps one trust file (`~/.cognia/trusted-folders.json`, read by
// `crates/cognia-hooks/src/trust.rs` and `cli/src/config/trusted-folders.ts`).
// Before a mutating or executing tool runs, the sidecar asks the Host over
// `host_rpc` whether the turn's folders (its `cwd` and `additionalDirectories`,
// read live) are trusted, so a revocation reaches a running turn at its next
// tool call (D08) and every Host — desktop, headless, the CLI — enforces the
// same table whatever the client that built the send did.
//
// The table: the Claude Agent SDK's native mutators and the plugin-tool prefix
// from `lib/workspace/restricted-mode.json`, plus every built-in that needs
// approval. Read-only tools always run, so an untrusted folder can still be
// inspected. Instruction text (AGENTS.md, CLAUDE.md) is outside the boundary
// (D09). A Host that cannot answer restricts: trust is never assumed.

import restrictedMode from "../../../lib/workspace/restricted-mode.json" with { type: "json" }

import type { HostRpcClient } from "../platform/host-rpc.ts"
import { BUILTIN_SERVER_NAME, MUTATING_TOOL_NAMES } from "./tool-catalog/catalog.ts"
import { splitToolName } from "./tool-catalog/names.ts"

/** The `host_rpc` method the Host answers from its trust file. */
export const WORKSPACE_TRUST_CHECK_METHOD = "workspaceTrust.check"

/** A trust check is one `stat` on the Host; anything slower is a stuck Host. */
const CHECK_TIMEOUT_MS = 10_000

const SDK_NATIVE_MUTATING_TOOLS: ReadonlySet<string> = new Set(
  restrictedMode.sdkNativeMutatingTools
)
const DENIED_PREFIXES: readonly string[] = restrictedMode.deniedToolPrefixes

/** Whether Restricted Mode denies `toolName` (the name the rail calls it by). */
export function isRestrictedTool(toolName: string): boolean {
  if (SDK_NATIVE_MUTATING_TOOLS.has(toolName)) return true
  if (DENIED_PREFIXES.some((prefix) => toolName.startsWith(prefix))) return true
  const { server, bare } = splitToolName(toolName)
  return (server === null || server === BUILTIN_SERVER_NAME) && MUTATING_TOOL_NAMES.has(bare)
}

/** The `SendOptions` fields the gate reads, live on every check. */
export interface WorkspaceTrustSendOptions {
  cwd?: unknown
  additionalDirectories?: unknown
}

/** One folder's standing as the Host answers it. */
export interface FolderTrust {
  path: string
  restricted: boolean
  error?: string
}

/** The Host's answer for a set of folders. */
export interface WorkspaceTrustAnswer {
  restricted: boolean
  folders: FolderTrust[]
}

/** The folders a turn works in: `cwd` first, then the extra directories. */
export function turnFolders(sendOptions: WorkspaceTrustSendOptions | null | undefined): string[] {
  const out: string[] = []
  const add = (value: unknown) => {
    if (typeof value === "string" && value.trim() && !out.includes(value)) out.push(value)
  }
  add(sendOptions?.cwd)
  if (Array.isArray(sendOptions?.additionalDirectories)) {
    for (const dir of sendOptions.additionalDirectories) add(dir)
  }
  return out
}

function readAnswer(value: unknown, roots: readonly string[]): WorkspaceTrustAnswer {
  const record =
    typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {}
  const folders = Array.isArray(record.folders)
    ? record.folders.flatMap((entry): FolderTrust[] => {
        if (typeof entry !== "object" || entry === null) return []
        const folder = entry as Record<string, unknown>
        if (typeof folder.path !== "string") return []
        return [
          {
            path: folder.path,
            // Anything but an explicit `false` restricts.
            restricted: folder.restricted !== false,
            ...(typeof folder.error === "string" ? { error: folder.error } : {}),
          },
        ]
      })
    : []
  // An answer that does not cover every root, or does not say `false`, restricts.
  const covered = roots.every((root) => folders.some((folder) => folder.path === root))
  const restricted = record.restricted !== false || !covered || folders.some((f) => f.restricted)
  return { restricted, folders }
}

export interface WorkspaceTrustGate {
  /** Ask the Host about the turn's folders now. */
  check(): Promise<WorkspaceTrustAnswer>
  /**
   * Why `toolName` may not run now, or `null` when it may: read-only tools and
   * turns without a folder never ask the Host.
   */
  denial(toolName: string): Promise<string | null>
  /** Whether hooks from the folder's project and local settings may run now. */
  projectContentAllowed(): Promise<boolean>
}

function denialMessage(toolName: string, answer: WorkspaceTrustAnswer): string {
  const folder = answer.folders.find((f) => f.restricted)
  if (folder?.error) {
    return `Restricted Mode: "${toolName}" did not run because workspace trust could not be checked (${folder.error}). Read-only tools still work.`
  }
  const where = folder ? `"${folder.path}" is not a trusted folder` : "this folder is not trusted"
  return `Restricted Mode: "${toolName}" did not run because ${where}. Read-only tools still work; trusting the folder lets this turn change files and run commands.`
}

/**
 * The gate for one session. `null` without a Host channel: a sidecar with no
 * Host has nobody to answer (unit tests); every production launch has one.
 */
export function createWorkspaceTrustGate({
  hostRpc,
  sendOptions,
}: {
  hostRpc: Pick<HostRpcClient, "call"> | null | undefined
  sendOptions: WorkspaceTrustSendOptions | null | undefined
}): WorkspaceTrustGate | null {
  if (!hostRpc) return null
  async function check(): Promise<WorkspaceTrustAnswer> {
    const roots = turnFolders(sendOptions)
    if (roots.length === 0) return { restricted: false, folders: [] }
    try {
      const answer = await hostRpc!.call(
        WORKSPACE_TRUST_CHECK_METHOD,
        { roots },
        { timeoutMs: CHECK_TIMEOUT_MS }
      )
      return readAnswer(answer, roots)
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      return {
        restricted: true,
        folders: roots.map((path) => ({ path, restricted: true, error: reason })),
      }
    }
  }
  return {
    check,
    async denial(toolName) {
      if (!isRestrictedTool(toolName)) return null
      const answer = await check()
      return answer.restricted ? denialMessage(toolName, answer) : null
    },
    async projectContentAllowed() {
      return !(await check()).restricted
    },
  }
}
