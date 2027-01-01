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

/** The line a capped result carries in front of its body: which tool ran and how it ended. */
export function formatToolHeader(toolName: string, isError: boolean): string {
  return `[tool: ${toolName} | status: ${isError ? "error" : "ok"}]`
}

/** `text` without the header line an earlier cap put there, and that line with its newline. */
export function splitToolHeader(text: string): { header: string; body: string } {
  const header = /^\[tool: [^\n]{1,256} \| status: (?:ok|error)\]\n/.exec(text)?.[0] ?? ""
  return { header, body: text.slice(header.length) }
}

interface StructuredBatchItem {
  status?: unknown
  preview?: unknown
  warnings?: unknown
  outputTruncated?: unknown
  [key: string]: unknown
}

const PASSED_PREVIEW = "(preview omitted during compaction; read logRef if present)"
const PREVIEW_CUT = "… (compacted) …\n"

/** The end of a failed check's output that fits `maxBytes` once it is a JSON string. */
function previewTail(preview: string, maxBytes: number): string {
  const cut = preview.startsWith(PREVIEW_CUT)
  const text = cut ? preview.slice(PREVIEW_CUT.length) : preview
  const fits = (value: string) => Buffer.byteLength(JSON.stringify(value)) - 2 <= maxBytes
  if (fits(preview)) return preview
  let low = 0
  let high = Math.min(text.length, maxBytes)
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (fits(PREVIEW_CUT + text.slice(text.length - mid))) low = mid
    else high = mid - 1
  }
  if (low > 0 && /[\uDC00-\uDFFF]/.test(text[text.length - low]!)) low -= 1
  return low >= 16 ? PREVIEW_CUT + text.slice(text.length - low) : ""
}

/**
 * Cap a structured `verification_batch` JSON payload to `maxBytes` of UTF-8 by
 * trimming ONLY preview bodies (and passed warnings if needed), while ALWAYS
 * preserving conclusion, status, summary, `pending`, and every check's
 * `status`, `reason`, and `logRef`. A header line in front of the payload is
 * kept and not counted, so capping a capped result again changes nothing under
 * the same limit and only trims further under a smaller one. Returns `null`
 * when `text` is not a structured batch.
 */
export function capStructuredToolText(
  text: string,
  maxBytes: number
): { text: string; truncated: boolean } | null {
  const { header, body } = splitToolHeader(text)
  if (!body.startsWith("{") || !body.includes('"verification_batch"')) return null
  if (Buffer.byteLength(body) <= maxBytes) return { text, truncated: false }
  let parsed: Record<string, unknown>
  try {
    const value = JSON.parse(body) as unknown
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
  const done = (out: string) => ({ text: header + out, truncated: out !== body })

  // Step 1: drop previews on passed items first (keep status/elapsed/logRef/warnings).
  for (const item of items) {
    if (item.status === "passed" && typeof item.preview === "string" && item.preview.length > 0) {
      item.preview = PASSED_PREVIEW
      item.outputTruncated = true
    }
  }
  let out = render()
  if (Buffer.byteLength(out) <= maxBytes) return done(out)

  // Step 2: drop warnings on passed items if still over budget.
  for (const item of items) {
    if (item.status === "passed" && Array.isArray(item.warnings)) {
      delete item.warnings
    }
  }
  out = render()
  if (Buffer.byteLength(out) <= maxBytes) return done(out)

  // Step 3: trim previews on remaining (failed/timed_out/cancelled) items to fit
  // the remaining budget while keeping every metadata field and logRef intact.
  const trimmed = items.flatMap((item) =>
    typeof item.preview === "string" && item.preview.length > 0 && item.status !== "passed"
      ? [{ item, preview: item.preview }]
      : []
  )
  for (const { item } of trimmed) {
    item.preview = ""
    item.outputTruncated = true
  }
  const available = maxBytes - Buffer.byteLength(render())
  if (available > 0) {
    const share = Math.floor(available / trimmed.length)
    for (const { item, preview } of trimmed) item.preview = previewTail(preview, share)
  }

  // Even if metadata + logRefs alone exceed a tiny `maxBytes`, keep them
  // intact instead of slicing JSON in half and losing `pending`/logRefs.
  return done(render())
}
