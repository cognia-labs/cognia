/**
 * Shared RFC 4180 CSV cell/row formatting.
 *
 * Wraps cells containing commas, quotes, CR, or LF in double quotes and doubles
 * embedded quotes. `null` / `undefined` format as empty strings.
 */

export function csvEscape(value: unknown): string {
  if (value === null || value === undefined) return ""
  const text = typeof value === "string" ? value : String(value)
  if (text.includes(",") || text.includes('"') || text.includes("\n") || text.includes("\r")) {
    return `"${text.replace(/"/g, '""')}"`
  }
  return text
}

export function csvRow(cells: readonly unknown[]): string {
  return cells.map(csvEscape).join(",")
}
