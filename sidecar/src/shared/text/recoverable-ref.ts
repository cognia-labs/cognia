// A pointer from a shortened tool output to where its complete text still lives.
//
// A tool that cannot inline its whole output (a bash spill file or an archived
// JSON result) states one reference on the output's first line, saying where the
// rest is. Every later shortening — the compaction cap on retained tool
// results, the clip on the summary model's transcript — keeps head and tail
// and drops the middle, and a cut that rewrites or wraps the head (a header,
// a JSON re-serialization) could still lose it; the model then lost its only
// way back to the full output.
//
// So the line has one fixed shape and one fixed place, and every cut that
// shortens a tool body re-adds it (`keepRecoverableRefs`). Only the first line
// counts: a reference-shaped line further down is the output's own data (a log
// the tool printed), untrusted, and is cut like the rest of it.

/** Opening and closing of every reference line. */
const REF_OPEN = "[full output: "
const REF_CLOSE_COMPLETE = " — read this file with the read tool for the complete output]"
const REF_CLOSE_RETAINED = " — read this file with the read tool for the retained output]"

/** Longest reference honored: a real path and size fit well inside it. */
const MAX_REF_CHARS = 1_024

export const RESULT_READER = "read_tool_result"

export function formatResultRef(id: string): string {
  return `[${RESULT_READER} result_id=${id}]`
}

/**
 * One reference line: the file holding the spilled output, and either its full
 * size or the exact retained prefix when the single-file spill limit capped it.
 */
export function formatRecoverableRef(
  path: string,
  totalChars: number,
  opts?: { retainedChars?: number | undefined }
): string {
  const retained = opts?.retainedChars
  if (typeof retained === "number" && retained >= 0 && retained < totalChars) {
    const omitted = totalChars - retained
    return `${REF_OPEN}${path} (retained first ${retained} of ${totalChars} characters; ${omitted} omitted by spill limit)${REF_CLOSE_RETAINED}`
  }
  return `${REF_OPEN}${path} (${totalChars} characters)${REF_CLOSE_COMPLETE}`
}

/**
 * The reference `text` states on its first line (after any label the tool
 * kernel puts in front, such as `bash: ` on a failure), or null.
 */
export function leadingRecoverableRef(text: string): string | null {
  const lineEnd = text.indexOf("\n")
  const first = lineEnd < 0 ? text : text.slice(0, lineEnd)
  if (/^\[read_tool_result result_id=[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\]$/.test(first))
    return first
  const at = first.indexOf(REF_OPEN)
  if (at < 0) return null
  for (const closer of [REF_CLOSE_COMPLETE, REF_CLOSE_RETAINED]) {
    const close = first.indexOf(closer, at)
    if (close >= 0) {
      const ref = first.slice(at, close + closer.length)
      return ref.length <= MAX_REF_CHARS ? ref : null
    }
  }
  return null
}

/**
 * `shortened` with the reference `original` states on its first line put back
 * in front when the cut lost it. Anything else returns `shortened` unchanged.
 */
export function keepRecoverableRefs(original: string, shortened: string): string {
  const ref = leadingRecoverableRef(original)
  return ref && !shortened.includes(ref) ? `${ref}\n${shortened}` : shortened
}

interface StructuredBatchItem {
  status?: unknown
  preview?: unknown
  warnings?: unknown
  outputTruncated?: unknown
  [key: string]: unknown
}

/**
 * Cap a structured `verification_batch` JSON payload by trimming ONLY preview
 * bodies (and passed warnings if needed), while ALWAYS preserving conclusion,
 * status, summary, `pending`, and every check's `status`, `reason`, and
 * `logRef`. Returns `null` when `text` is not an oversized structured batch.
 */
export function capStructuredToolText(
  text: string,
  maxChars: number
): { text: string; truncated: boolean } | null {
  if (text.length <= maxChars) return null
  if (!text.startsWith("{") || !text.includes('"verification_batch"')) return null
  let parsed: Record<string, unknown>
  try {
    const value = JSON.parse(text) as unknown
    if (!value || typeof value !== "object" || Array.isArray(value)) return null
    parsed = value as Record<string, unknown>
  } catch {
    return null
  }
  if (parsed.kind !== "verification_batch" || !Array.isArray(parsed.results)) return null

  const items: StructuredBatchItem[] = (parsed.results as unknown[]).map((row) =>
    row && typeof row === "object" ? { ...(row as StructuredBatchItem) } : {}
  )
  const render = () => JSON.stringify({ ...parsed, results: items })

  // Step 1: drop previews on passed items first (keep status/elapsed/logRef/warnings).
  for (const item of items) {
    if (item.status === "passed" && typeof item.preview === "string" && item.preview.length > 0) {
      item.preview = "(preview omitted during compaction; read logRef if present)"
      item.outputTruncated = true
    }
  }
  let out = render()
  if (out.length <= maxChars) return { text: out, truncated: true }

  // Step 2: drop warnings on passed items if still over budget.
  for (const item of items) {
    if (item.status === "passed" && Array.isArray(item.warnings)) {
      delete item.warnings
    }
  }
  out = render()
  if (out.length <= maxChars) return { text: out, truncated: true }

  // Step 3: trim previews on remaining (failed/timed_out/cancelled) items to fit
  // the remaining character budget while keeping every metadata field and logRef intact.
  const previewIndices: number[] = []
  for (let i = 0; i < items.length; i++) {
    const preview = items[i]!.preview
    if (typeof preview === "string" && preview.length > 0 && items[i]!.status !== "passed") {
      previewIndices.push(i)
    }
  }
  if (previewIndices.length > 0) {
    const savedPreviews = previewIndices.map((i) => String(items[i]!.preview))
    for (const i of previewIndices) {
      items[i]!.preview = ""
      items[i]!.outputTruncated = true
    }
    const skeletonLen = render().length
    const available = maxChars - skeletonLen
    if (available > 0) {
      const perItem = Math.floor(available / previewIndices.length)
      const marker = "… (compacted) …\n"
      for (let k = 0; k < previewIndices.length; k++) {
        const idx = previewIndices[k]!
        const orig = savedPreviews[k]!
        if (perItem > marker.length + 16) {
          const keep = Math.min(orig.length, perItem - marker.length)
          items[idx]!.preview = keep < orig.length ? `${marker}${orig.slice(-keep)}` : orig
        }
      }
    }
  }

  // Final pass: even if metadata + logRefs alone exceed a tiny `maxChars`,
  // keep them intact instead of slicing JSON in half and losing `pending`/logRefs.
  return { text: render(), truncated: true }
}
