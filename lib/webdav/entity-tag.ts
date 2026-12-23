/** Entity tags (RFC 9110 §8.8.3) as a server writes them: `"abc"`, or `W/"abc"` when weak. */

/** Some servers name a tag without its quotes in PROPFIND; one resource then has two spellings. */
export function parseEntityTag(raw: string | null | undefined): string | undefined {
  const tag = raw?.trim()
  if (!tag) return undefined
  return /^(W\/)?".*"$/.test(tag) ? tag : `"${tag}"`
}

/** `If-Match` compares strongly: a server must refuse a weak tag there, so never send one. */
export function isStrongEntityTag(tag: string): boolean {
  return !tag.startsWith("W/")
}

/** Weak comparison: enough to notice that a resource changed. */
export function sameEntityTag(a: string, b: string): boolean {
  return a.replace(/^W\//, "") === b.replace(/^W\//, "")
}
