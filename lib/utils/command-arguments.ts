/**
 * One argument per nonblank line. Interior spaces belong to the argument.
 */
export function parseArgumentLines(text: string): string[] | undefined {
  const args = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  return args.length > 0 ? args : undefined
}

/** Inverse of {@link parseArgumentLines} — args back to textarea text. */
export function formatArgumentLines(args: readonly string[] | undefined): string {
  return args?.join("\n") ?? ""
}

/**
 * Single quotes are literal characters on Windows (`cmd /C`).
 */
export function shellQuote(value: string, osFamily?: string): string {
  if (/^[A-Za-z0-9@._:/-]+$/.test(value)) return value
  if (osFamily === "windows") {
    return `"${value.replace(/"/g, '\\"')}"`
  }
  return `'${value.replace(/'/g, `'\\''`)}'`
}
