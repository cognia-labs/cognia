/**
 * One tall image sent as several pieces.
 *
 * A scrolled screenshot fitted whole to the model's image ceiling loses its
 * text, so dispatch cuts it (`fitImageForModel`) and sends the pieces with a note
 * that they are one picture. Every transcript part they become carries an
 * {@link ImageSliceInfo}, so resending, putting the turn back in the composer
 * and rendering all still know them as one attachment.
 *
 * The descriptor is persisted in message rows and synced to other devices, so
 * it is read back through {@link imageSliceInfoOfPart}, never cast.
 */

export interface ImageSliceInfo {
  /** Groups this attachment's pieces. Unique per attachment per message. */
  groupId: string
  /** Position from the top, from 0. The note that follows the pieces has none. */
  index?: number
  count: number
}

/** Transcript key under which a part carries its {@link ImageSliceInfo}. */
export const IMAGE_SLICE_PART_KEY = "imageSlice" as const

/** What the model is told right after the pieces. */
export function imageSlicesNote(count: number): string {
  return `The ${count} images just above are consecutive parts of one tall image, in order from top to bottom. Neighbouring parts overlap slightly.`
}

/** The descriptor on a transcript part, if it carries one. Malformed reads as null. */
export function imageSliceInfoOfPart(part: unknown): ImageSliceInfo | null {
  if (!part || typeof part !== "object") return null
  const value = (part as Record<string, unknown>)[IMAGE_SLICE_PART_KEY]
  if (!value || typeof value !== "object") return null
  const { groupId, index, count } = value as Record<string, unknown>
  if (typeof groupId !== "string" || !groupId) return null
  if (typeof count !== "number" || !Number.isInteger(count) || count < 2) return null
  if (index === undefined) return { groupId, count }
  if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index >= count) {
    return null
  }
  return { groupId, index, count }
}
