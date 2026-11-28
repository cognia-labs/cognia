/** @jest-environment node */
import {
  HOOK_PII_BLOCK_REASON,
  HOOK_TEXT_WITHHELD,
  gateHookPayload,
  redactHookText,
} from "./outbound"

let deepCheckPasses = true
let textCheckPasses = true
jest.mock("@cognia/redact", () => {
  const actual = jest.requireActual<typeof import("@cognia/redact")>("@cognia/redact")
  return {
    ...actual,
    hasNoLeakingPiiDeep: (value: unknown) => deepCheckPasses && actual.hasNoLeakingPiiDeep(value),
    hasNoLeakingPii: (value: string) => textCheckPasses && actual.hasNoLeakingPii(value),
  }
})
beforeEach(() => {
  deepCheckPasses = true
  textCheckPasses = true
})

describe("gateHookPayload", () => {
  it("redacts what it can", () => {
    expect(gateHookPayload(JSON.stringify({ prompt: "email alice@example.com" }))).toEqual({
      body: '{"prompt":"email <EMAIL_001>"}',
    })
  })

  it("passes a clean payload through unchanged", () => {
    expect(gateHookPayload('{"tool_name":"Bash"}')).toEqual({ body: '{"tool_name":"Bash"}' })
  })

  it("withholds the payload when the redacted text still leaks", () => {
    deepCheckPasses = false
    expect(gateHookPayload('{"tool_name":"Bash"}')).toEqual({ block: HOOK_PII_BLOCK_REASON })
  })
})

describe("redactHookText", () => {
  it("redacts what it can and withholds what it cannot", () => {
    expect(redactHookText("denied for alice@example.com")).toBe("denied for <EMAIL_001>")
    // A text the detectors still flag after redaction is withheld whole.
    textCheckPasses = false
    expect(redactHookText("denied")).toBe(HOOK_TEXT_WITHHELD)
  })
})
