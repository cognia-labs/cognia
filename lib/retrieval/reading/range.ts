/**
 * Selecting a range of a document snapshot (ADR-0115 §12): a section, an
 * inclusive page range or a half-open UTF-16 character range, narrowed in
 * that order, and checked against the revision the caller pinned. Shared by
 * every document reader, so a section or a page means the same in each.
 */
import type { DocumentSection, DocumentSnapshot } from "@cognia/document/types"
import { failReading, readingIdentifier, readingNumber } from "@cognia/rag/reading-errors"

export interface ReadRangeRequest {
  documentVersion?: string
  sectionId?: string
  pageStart?: number
  pageEnd?: number
  charStart?: number
  charEnd?: number
}

type Snapshot = Pick<DocumentSnapshot, "originalText" | "contentHash" | "structure">

/** The version a structured snapshot is cited by: its structure's hash, else its text's. */
export function documentVersionOf(snapshot: Snapshot): string {
  return snapshot.structure?.contentHash ?? snapshot.contentHash
}

export function selectRange(
  snapshot: Snapshot,
  request: ReadRangeRequest
): { start: number; end: number; section?: DocumentSection } {
  if (
    request.documentVersion !== undefined &&
    request.documentVersion !== documentVersionOf(snapshot)
  )
    failReading("revision_unavailable")
  const max = snapshot.originalText.length
  let start = 0
  let end = max
  let section: DocumentSection | undefined
  if (request.sectionId !== undefined) {
    readingIdentifier(request.sectionId)
    section = snapshot.structure?.nodes.find((node) => node.id === request.sectionId)
    if (!section) failReading("section_unavailable")
    start = section.charStart
    end = section.charEnd
  }
  if (request.pageStart !== undefined || request.pageEnd !== undefined) {
    const first = readingNumber(
      request.pageStart !== undefined ? request.pageStart : request.pageEnd,
      1,
      1,
      1_000_000
    )
    const last = readingNumber(request.pageEnd, first, first, 1_000_000)
    const pages =
      snapshot.structure?.pages.filter(
        (page) => page.pageNumber >= first && page.pageNumber <= last
      ) ?? []
    if (pages.length !== last - first + 1) failReading("page_unavailable")
    start = Math.max(start, pages[0]!.charStart)
    end = Math.min(end, pages[pages.length - 1]!.charEnd)
  }
  start = readingNumber(request.charStart, start, start, end)
  end = readingNumber(request.charEnd, end, start, end)
  if (start > end || start < 0 || end > max) failReading("invalid_arguments")
  return { start, end, ...(section ? { section } : {}) }
}

/** Read `[start, end)` within the call's and the run's character limits. */
export function sliceWithinBudget(
  snapshot: Snapshot,
  range: { start: number; end: number },
  limits: { maxChars: number; remainingChars: number }
): { text: string; end: number; nextCharStart: number | null } {
  if (limits.remainingChars <= 0) failReading("read_budget_exhausted")
  const end = Math.min(
    range.end,
    range.start + limits.maxChars,
    range.start + limits.remainingChars
  )
  return {
    text: snapshot.originalText.slice(range.start, end),
    end,
    nextCharStart: end < range.end ? end : null,
  }
}

/** The pages a range touches. */
export function pagesInRange(snapshot: Snapshot, start: number, end: number) {
  return (
    snapshot.structure?.pages.filter((page) => page.charStart < end && page.charEnd > start) ?? []
  )
}

/** The page a character offset falls on. */
export function pageAt(snapshot: Snapshot, offset: number) {
  return snapshot.structure?.pages.find((page) => page.charStart <= offset && page.charEnd > offset)
}
