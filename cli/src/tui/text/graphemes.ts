/** Unicode grapheme-cluster helpers shared by terminal width and input editing. */

export interface GraphemeSegment {
  segment: string
  index: number
  end: number
}

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" })

export function graphemeSegments(text: string): GraphemeSegment[] {
  return Array.from(segmenter.segment(text), ({ segment, index }) => ({
    segment,
    index,
    end: index + segment.length,
  }))
}

export function previousGraphemeBoundary(text: string, offset: number): number {
  const clamped = Math.max(0, Math.min(offset, text.length))
  if (clamped === 0) return 0
  const cluster = segmenter.segment(text).containing(clamped - 1)
  return cluster ? cluster.index : 0
}

export function nextGraphemeBoundary(text: string, offset: number): number {
  const clamped = Math.max(0, Math.min(offset, text.length))
  const cluster = segmenter.segment(text).containing(clamped)
  return cluster ? cluster.index + cluster.segment.length : text.length
}

/** Snap an arbitrary UTF-16 offset backward to the containing cluster's start. */
export function snapToGraphemeBoundary(text: string, offset: number): number {
  const clamped = Math.max(0, Math.min(offset, text.length))
  if (clamped === text.length) return clamped
  const cluster = segmenter.segment(text).containing(clamped)
  return cluster ? cluster.index : text.length
}
