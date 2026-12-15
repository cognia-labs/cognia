import { createCredentialEchoMask } from "./credential-echo"

describe("createCredentialEchoMask", () => {
  it("preserves untouched text and redacts JSON-escaped, URL and base64 values", () => {
    const secret = "vendor/token+one"
    const mask = createCredentialEchoMask([secret])
    expect(mask.hideText(' { "item": 1 } ')).toBe(' { "item": 1 } ')
    const data = JSON.stringify({
      token: secret,
      b64: btoa(secret),
      link: encodeURIComponent(secret),
    })
    expect(JSON.parse(mask.hideText(data))).toEqual({
      token: "[REDACTED]",
      b64: "[REDACTED]",
      link: "[REDACTED]",
    })
    expect(createCredentialEchoMask([]).hideText("ok")).toBe("ok")
  })

  it("keeps typed errors while covering custom transport fields and cycles", () => {
    const token = "vendor-credential"
    const info = Object.assign(new Error(token), { requestId: 42, data: { [token]: token } })
    Object.defineProperty(info, "cause", { value: info })
    const clean = createCredentialEchoMask([token]).hideError(info) as typeof info
    expect(clean).toBeInstanceOf(Error)
    expect(clean.cause).toBe(clean)
    expect(clean.message).toBe("[REDACTED]")
    expect(clean.data).toEqual({ "[REDACTED]": "[REDACTED]" })
    expect(clean.requestId).toBe(42)
  })
})
