import { customAlphabet } from "nanoid"

/**
 * The random part of a row id: 16 letters and digits from the platform's secure
 * random source (82 bits). Rows are merged across a person's devices by id
 * (ADR-0215), and a bulk import mints thousands in one millisecond, so two rows
 * sharing an id would silently become one.
 */
export const randomIdPart = customAlphabet("0123456789abcdefghijklmnopqrstuvwxyz", 16)

/** A new row's id: `<prefix>_<time>_<random>`, which sorts by when it was made. */
export function newRowId(prefix: string, now: number = Date.now()): string {
  return `${prefix}_${now.toString(36)}_${randomIdPart()}`
}
