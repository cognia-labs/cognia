import {
  PENDING_INVITATION_KEY,
  clearPendingInvitation,
  isInvitationTokenShaped,
  readPendingInvitation,
  redemptionOperationFor,
  rememberPendingInvitation,
} from "./pending-invitation"

function memory() {
  const map = new Map<string, string>()
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
    removeItem: (key: string) => void map.delete(key),
    map,
  }
}

const TOKEN = "Qm9uam91ciBsZSBtb25kZSwgamUgc3VpcyB1biB0b2tlbg"

describe("pending invitation", () => {
  it("keeps a token-shaped value and hands it back", () => {
    const s = memory()
    expect(rememberPendingInvitation(`  ${TOKEN}  `, s)).toBe(true)
    expect(readPendingInvitation(s)).toEqual({ token: TOKEN, operationId: null, subject: null })
    clearPendingInvitation(s)
    expect(readPendingInvitation(s)).toBeNull()
  })

  /** A pasted URL, a sentence, or an empty string is not a token. */
  it("refuses anything that is not shaped like a token", () => {
    const s = memory()
    expect(rememberPendingInvitation("https://example.com/invite?token=x", s)).toBe(false)
    expect(rememberPendingInvitation("", s)).toBe(false)
    expect(rememberPendingInvitation("short", s)).toBe(false)
    expect(s.map.size).toBe(0)
    expect(isInvitationTokenShaped(TOKEN)).toBe(true)
  })

  it("drops a stored value that is not a pending-invitation record", () => {
    for (const raw of [
      "not a token at all!",
      TOKEN,
      JSON.stringify({ token: "short" }),
      JSON.stringify(["x"]),
    ]) {
      const s = memory()
      s.setItem(PENDING_INVITATION_KEY, raw)
      expect(readPendingInvitation(s)).toBeNull()
      expect(s.map.has(PENDING_INVITATION_KEY)).toBe(false)
    }
  })

  it("fixes one operation per account and keeps it across re-opening the same link", () => {
    const s = memory()
    let minted = 0
    const mint = () => `op_${++minted}_xxxxxxxx`
    rememberPendingInvitation(TOKEN, s)
    expect(redemptionOperationFor(TOKEN, "sub-ada", mint, s)).toBe("op_1_xxxxxxxx")
    expect(redemptionOperationFor(TOKEN, "sub-ada", mint, s)).toBe("op_1_xxxxxxxx")
    // Opening the link again must not throw the attempt away.
    rememberPendingInvitation(TOKEN, s)
    expect(readPendingInvitation(s)).toEqual({
      token: TOKEN,
      operationId: "op_1_xxxxxxxx",
      subject: "sub-ada",
    })
    // Another account gets its own operation.
    expect(redemptionOperationFor(TOKEN, "sub-bob", mint, s)).toBe("op_2_xxxxxxxx")
    expect(readPendingInvitation(s)?.subject).toBe("sub-bob")
    // A different token starts over.
    const other = "T3RoZXJUb2tlbk90aGVyVG9rZW5PdGhlcg"
    rememberPendingInvitation(other, s)
    expect(readPendingInvitation(s)).toEqual({ token: other, operationId: null, subject: null })
    // Without a readable subject nothing is bound, so nothing can be resumed wrongly.
    expect(redemptionOperationFor(other, null, mint, s)).toBe("op_3_xxxxxxxx")
    expect(readPendingInvitation(s)).toEqual({ token: other, operationId: null, subject: null })
  })

  it("does not keep an operation stored without its account", () => {
    const s = memory()
    s.setItem(PENDING_INVITATION_KEY, JSON.stringify({ token: TOKEN, operationId: "op_orphaned1" }))
    expect(readPendingInvitation(s)).toEqual({ token: TOKEN, operationId: null, subject: null })
  })
})
