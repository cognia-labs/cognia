// The words a symbol is found by, and the full-text expressions a query becomes.
//
// Both sides must cut text the same way, so both live here. SQLite's tokenizer
// splits at everything that is not a letter or digit, which leaves two kinds of
// text it cannot take apart: identifiers (`parseHtmlFile` is one word to it) and
// scripts written without spaces (a Chinese sentence is one word to it).
// Identifiers are also indexed as their parts. Unspaced text is indexed as
// overlapping pairs, so any run of two or more characters is found as a phrase
// wherever it stands; the last character stands alone, so that every single
// character starts some word.

const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}ー々]+/gu
const WORD = /[\p{L}\p{N}]+/gu

/** `代码索引` → `代码 码索 索引 引`. */
function pairs(run: string): string[] {
  const characters = [...run]
  return characters.map((character, at) => character + (characters[at + 1] ?? ""))
}

/** Text as the index stores it. */
export function indexedText(text: string): string {
  return text.replace(UNSPACED, (run) => ` ${pairs(run).join(" ")} `)
}

/** `parseHTMLFile2` → `parse`, `HTML`, `File`, `2`. */
export function identifierParts(identifier: string): string[] {
  return identifier.match(/\p{Lu}+(?!\p{Ll})|\p{Lu}?[\p{Ll}\p{Lo}\p{Lm}]+|\p{N}+/gu) ?? []
}

/** The parts of every identifier in `text`; a name that is one part adds nothing. */
export function indexedParts(text: string): string {
  const out: string[] = []
  for (const [word] of text.matchAll(WORD)) {
    const parts = identifierParts(word)
    if (parts.length > 1) out.push(...parts)
  }
  return out.join(" ")
}

/** The words of a query, as they can stand in a text: letters and digits only. */
export function queryWords(query: string): string[] {
  const out = new Set<string>()
  for (const [word] of query.normalize("NFC").matchAll(WORD)) {
    for (const spaced of word.split(UNSPACED)) if (spaced) out.add(spaced)
    for (const [run] of word.matchAll(UNSPACED)) {
      const inner = pairs(run)
      for (const pair of inner.length > 1 ? inner.slice(0, -1) : inner) out.add(pair)
    }
  }
  return [...out]
}

const quote = (words: string): string => `"${words}"`

/**
 * A query, as full-text expressions from strict to loose. Each finds everything
 * the one before it finds.
 */
export interface SearchExpressions {
  /** Every word of the query, in any order. */
  all: string
  /** Any word of it, or part of an identifier in it. */
  any: string
}

/** Null when the query has no letter or digit in it. */
export function searchExpressions(query: string): SearchExpressions | null {
  const all: string[] = []
  const any: string[] = []
  for (const [word] of query.normalize("NFC").matchAll(WORD)) {
    let from = 0
    const spaced = (text: string) => {
      if (!text) return
      const parts = identifierParts(text)
      const whole = `${quote(text)}*`
      // `parseFile` also means a symbol with those two parts side by side.
      const forms = parts.length > 1 ? [whole, quote(parts.join(" "))] : [whole]
      all.push(forms.length > 1 ? `(${forms.join(" OR ")})` : whole)
      any.push(whole, ...(parts.length > 1 ? parts.map((part) => `${quote(part)}*`) : []))
    }
    for (const match of word.matchAll(UNSPACED)) {
      spaced(word.slice(from, match.index))
      from = match.index + match[0].length
      const run = pairs(match[0])
      if (run.length === 1) {
        all.push(`${quote(run[0]!)}*`)
        any.push(`${quote(run[0]!)}*`)
      } else {
        // The last character alone only marks the end of indexed text.
        const inner = run.slice(0, -1)
        all.push(quote(inner.join(" ")))
        any.push(...inner.map(quote))
      }
    }
    spaced(word.slice(from))
  }
  return all.length === 0 ? null : { all: all.join(" AND "), any: [...new Set(any)].join(" OR ") }
}
