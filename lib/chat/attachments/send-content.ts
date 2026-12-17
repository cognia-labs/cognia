import type { SendContent, SendContentBlock } from "@cognia/agent-config-types"
import type {
  AttachmentManifestEntry,
  AttachmentReject,
  DispatchOptions,
  SubmittedFile,
} from "./dispatch"

/**
 * Soft ceiling (in estimated tokens) for inlined document text. Above this the
 * composer asks the user to confirm before sending — we never silently truncate.
 * ~12k tokens ≈ a 50 KB text file.
 */
export const INLINE_TOKEN_CEILING = 12_000

/**
 * Build the final {@link SendContent} for a user turn: attachment blocks first,
 * then the trimmed user text. Falls back to a plain string when there are no
 * attachment blocks (keeps single-text turns wire-compatible with the old path).
 */
export async function buildSendContent(
  text: string,
  files: readonly SubmittedFile[],
  options: DispatchOptions = {}
): Promise<{
  content: SendContent
  rejected: AttachmentReject[]
  tokens: number
  manifest: AttachmentManifestEntry[]
}> {
  const trimmed = text.trim()
  if (!files.length) return { content: trimmed, rejected: [], tokens: 0, manifest: [] }

  const { buildAttachmentBlocks } = await import("./dispatch")
  const { blocks, rejected, tokens, manifest } = await buildAttachmentBlocks(files, {
    ...options,
    query: options.query ?? trimmed,
  })

  if (blocks.length === 0) {
    return { content: trimmed, rejected, tokens, manifest }
  }
  // Attachment blocks stay at indices 0..n-1 so `manifest[i]` keeps describing
  // `content[i]`; the user's own text (and any link context merged in later)
  // is appended after them.
  const out: SendContentBlock[] = [...blocks]
  if (trimmed) out.push({ type: "text", text: trimmed })
  return { content: out, rejected, tokens, manifest }
}
