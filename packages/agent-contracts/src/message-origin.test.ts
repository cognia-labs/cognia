import {
  applyMessageOrigin,
  HUMAN_MESSAGE_ORIGIN,
  withMessageOrigin,
  type MessageOriginCarrier,
} from "./message-origin"

describe("message origin", () => {
  it("stamps a turn's origin and clears one an earlier turn left", () => {
    const options: MessageOriginCarrier & { model: string } = { model: "m" }
    applyMessageOrigin(options, HUMAN_MESSAGE_ORIGIN)
    expect(options.messageOrigin).toEqual({ kind: "human" })
    applyMessageOrigin(options, undefined)
    expect("messageOrigin" in options).toBe(false)
    expect(options.model).toBe("m")
  })

  it("copies without touching the original and drops a stale origin", () => {
    const original = { model: "m", messageOrigin: { kind: "human" as const } }
    const copy = withMessageOrigin(original, undefined)
    expect("messageOrigin" in copy).toBe(false)
    expect(original.messageOrigin).toEqual({ kind: "human" })
    expect(withMessageOrigin({ model: "m" }, { kind: "channel", server: "lark" })).toEqual({
      model: "m",
      messageOrigin: { kind: "channel", server: "lark" },
    })
  })

  it("keeps the human origin immutable", () => {
    expect(Object.isFrozen(HUMAN_MESSAGE_ORIGIN)).toBe(true)
  })
})
