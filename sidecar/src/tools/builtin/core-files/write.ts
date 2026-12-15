// Core `write` tool — full-file create/overwrite with read-before-overwrite
// enforcement, BOM/EOL preservation, per-file serialization, and best-effort
// LSP diagnostics feedback after the write.

import path from "node:path"
import { createHash } from "node:crypto"
import fsp from "node:fs/promises"
import type { Stats } from "node:fs"
import { z } from "zod"

import { tool, type ToolArgs } from "../../kernel/define.ts"
import { toolError, toolText } from "../../kernel/result.ts"
import { assertNotSecretEscape } from "../../../policy/confinement/enforce.ts"
import { canonicalKey } from "../../state/read-tracker.ts"
import { decodeText, encodeText } from "./text-io.ts"
import { withFileLock } from "../../state/file-lock.ts"
import { resolveToolPath } from "../../../platform/fs/paths.ts"
import type { CoreFileToolContext, DiagnosticsSource } from "./context.ts"

export const LSP_DIAG_TIMEOUT_MS = 3_000
export const LSP_DIAG_MAX_CHARS = 4_000

export const writeShape = {
  file_path: z
    .string()
    .min(1)
    .describe(
      "Path of the file to write (absolute, or relative to the session working directory)."
    ),
  content: z.string().describe("Full content to write. Overwrites the existing file entirely."),
}

/**
 * Best-effort diagnostics block after a mutation. Never throws; returns ""
 * when LSP is unavailable, slow, or clean.
 */
export async function diagnosticsAfterWrite(
  lspResolver: DiagnosticsSource | null | undefined,
  absPath: string,
  version?: Stats,
  deadline = Date.now() + LSP_DIAG_TIMEOUT_MS
): Promise<string> {
  if (!lspResolver || typeof lspResolver.getDiagnostics !== "function") return ""
  const remaining = deadline - Date.now()
  if (remaining <= 0) return ""
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    let pending: string[] = []
    const diags = await Promise.race([
      lspResolver.getDiagnostics(absPath, {
        onPending: (ids) => {
          pending = ids
        },
      }),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), remaining)
      }),
    ])
    if (!Array.isArray(diags) || diags.length === 0) return ""
    if (version) {
      const current = await fsp.stat(absPath)
      if (
        version.ino !== current.ino ||
        version.ctimeMs !== current.ctimeMs ||
        version.size !== current.size
      )
        return ""
    }
    const { formatDiagnostics } = await import("../../../services/lsp/report.ts")
    const block = formatDiagnostics(absPath, diags, { minSeverity: 2 })
    if (!block) return ""
    const clipped =
      block.length > LSP_DIAG_MAX_CHARS ? `${block.slice(0, LSP_DIAG_MAX_CHARS)}…` : block
    const suffix = pending.length ? ` (pending: ${pending.join(", ")})` : ""
    return `\n\nDiagnostics after write${suffix}:\n${clipped}`
  } catch {
    return ""
  } finally {
    clearTimeout(timer)
  }
}

export async function diagnosticsForPatch(
  resolver: DiagnosticsSource | null | undefined,
  files: { path: string; version: Stats }[]
): Promise<string> {
  if (!resolver) return ""
  const deadline = Date.now() + LSP_DIAG_TIMEOUT_MS
  const blocks: string[] = []
  let next = 0
  async function worker() {
    while (next < files.length && Date.now() < deadline) {
      const index = next++
      const file = files[index]!
      blocks[index] = await diagnosticsAfterWrite(resolver, file.path, file.version, deadline)
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, files.length) }, worker))
  return blocks.join("")
}

export function createWriteTool({ cwd, readTracker, lspResolver }: CoreFileToolContext) {
  async function execWrite(args: ToolArgs<typeof writeShape>) {
    try {
      const abs = resolveToolPath(cwd, args.file_path)
      // Defence-in-depth: never write into a credential path, even when no
      // confinement policy is configured for this session.
      assertNotSecretEscape(cwd, abs)
      const saved = await withFileLock(canonicalKey(abs), async () => {
        let existing: Stats | null = null
        try {
          existing = await fsp.stat(abs)
        } catch {
          existing = null
        }
        let existingRaw: Buffer | null = null
        if (existing) {
          if (!existing.isFile()) return toolError(`not a regular file: ${abs}`)
          existingRaw = await fsp.readFile(abs)
          const existingSha = createHash("sha256").update(existingRaw).digest("hex")
          // Overwrites of existing files require a prior read this session.
          readTracker?.assertReadBefore(abs, {
            mtimeMs: existing.mtimeMs,
            size: existing.size,
            sha256: existingSha,
          })
        }

        // Normalize the incoming content once (used for the existing-file
        // re-encode and the line count) instead of decoding it twice.
        const decodedContent = decodeText(args.content).content

        // Preserve the existing file's BOM/EOL traits; new files are written
        // verbatim (LF unless the content itself carries CRLF).
        let payload = args.content
        if (existingRaw) {
          const traits = decodeText(existingRaw.toString("utf-8"))
          payload = encodeText(decodedContent, traits)
        }

        await fsp.mkdir(path.dirname(abs), { recursive: true })
        await fsp.writeFile(abs, payload, "utf-8")
        const st = await fsp.stat(abs)
        const writtenSha = createHash("sha256").update(Buffer.from(payload, "utf-8")).digest("hex")
        readTracker?.record(abs, { mtimeMs: st.mtimeMs, size: st.size, sha256: writtenSha })

        const lineCount = decodedContent.split("\n").length
        return { message: `${existing ? "Updated" : "Created"} ${abs} (${lineCount} lines).`, st }
      })
      if (!("st" in saved)) return saved
      return toolText(saved.message + (await diagnosticsAfterWrite(lspResolver, abs, saved.st)))
    } catch (err) {
      return toolError(err, "write")
    }
  }

  return tool(
    "write",
    "Create a new file or overwrite an existing one with the given content. Overwriting requires the file to have been read this session.",
    writeShape,
    execWrite,
    { alwaysLoad: true }
  )
}
