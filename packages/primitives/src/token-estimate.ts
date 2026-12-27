const CJK = /[぀-ヿ㐀-䶿一-鿿가-힯豈-﫿]/

export function isCjkCodePoint(char: string): boolean {
  return CJK.test(char)
}

/** Count each CJK character as one token and round up other code points in groups of four. */
export function estimateTokens(text: string): number {
  let cjk = 0
  let other = 0
  for (const char of text) {
    if (CJK.test(char)) cjk++
    else other++
  }
  return cjk + Math.ceil(other / 4)
}
