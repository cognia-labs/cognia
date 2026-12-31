import type { SDKMessage } from "@cognia/agent-config-types"
import { SdkToolEvents } from "./sdk-message"

const assistant = (...content: unknown[]) =>
  ({ type: "assistant", message: { content } }) as unknown as SDKMessage
const user = (content: unknown) => ({ type: "user", message: { content } }) as unknown as SDKMessage

const call = { type: "tool_use", id: "t1", name: "Bash", input: { command: "pnpm test" } }

describe("SdkToolEvents", () => {
  it("reports a call once, however often a streamed message repeats it", () => {
    const events = new SdkToolEvents()
    expect(events.read(assistant({ type: "text", text: "hi" }, call))).toEqual([
      { type: "tool-call", id: "t1", toolName: "Bash", input: { command: "pnpm test" } },
    ])
    expect(events.read(assistant(call))).toEqual([])
  })

  it("names the tool of a result, and hands over its output only when asked to", () => {
    const result = { type: "tool_result", tool_use_id: "t1", content: "1 passed", is_error: false }
    const quiet = new SdkToolEvents()
    quiet.read(assistant(call))
    expect(quiet.read(user([result]))).toEqual([
      {
        type: "tool-result",
        id: "t1",
        toolName: "Bash",
        input: { command: "pnpm test" },
        result: undefined,
        isError: false,
      },
    ])
    const full = new SdkToolEvents({ withResults: true })
    full.read(assistant(call))
    expect(full.read(user([result]))[0]).toMatchObject({ result: "1 passed" })
  })

  it("keeps a result whose call was never seen", () => {
    expect(
      new SdkToolEvents().read(user([{ type: "tool_result", tool_use_id: "x", is_error: true }]))
    ).toEqual([
      { type: "tool-result", id: "x", toolName: "unknown", result: undefined, isError: true },
    ])
  })

  it("ignores malformed calls and messages without content blocks", () => {
    const events = new SdkToolEvents()
    expect(events.read(assistant({ type: "tool_use", id: "t2", name: "Read" }, null))).toEqual([])
    expect(events.read(user("plain text"))).toEqual([])
    expect(events.read({ type: "result" } as unknown as SDKMessage)).toEqual([])
  })
})
