/**
 * Join dictated text to what stands beside it. Engines differ on whether a
 * final segment carries its leading space. Chinese boundaries and punctuation
 * must stay together.
 */
export function joinDictatedWords(left: string, right: string): string {
  const separate =
    /[\p{Script=Latin}\p{N}]/u.test(left.slice(-1)) && /^[\p{Script=Latin}\p{N}]/u.test(right)
  return left + (separate ? " " : "") + right
}
