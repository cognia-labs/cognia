import type {
  TriggerEvent,
  VisualWorkflow,
  WorkflowNodeKind,
} from "@cognia/plugin-contract/types/workflow/visual"
import { startInputsOf, validateStartInputs, withStartInputs } from "./start-inputs"

const schema = (name: string, type: string, required = false) => ({
  type: "object",
  properties: { [name]: { type } },
  ...(required ? { required: [name] } : {}),
})

const workflowWith = (inputSchema?: Record<string, unknown>) =>
  ({
    nodes: [
      { id: "start", type: "trigger.manual", data: { label: "start", params: { inputSchema } } },
    ],
  }) as unknown as VisualWorkflow

const started = (payload: unknown, kind: WorkflowNodeKind = "trigger.manual"): TriggerEvent => ({
  workflowId: "wf",
  kind,
  payload,
  originAt: 1,
})

describe("validateStartInputs", () => {
  it("checks a published interface against both supported payload shapes", () => {
    const declared = schema("topic", "string", true)
    expect(validateStartInputs({ topic: "daily" }, declared)).toEqual({ ok: true })
    expect(validateStartInputs({ input: { topic: "daily" } }, declared)).toEqual({ ok: true })
    expect(validateStartInputs(undefined, declared)).toEqual({
      ok: false,
      errors: [expect.stringContaining("topic")],
    })
    expect(validateStartInputs({ input: "direct" }, schema("input", "string", true))).toEqual({
      ok: true,
    })
    expect(validateStartInputs(undefined)).toEqual({ ok: true })
  })
})

describe("startInputsOf", () => {
  it("reads both shapes a starter hands over", () => {
    expect(startInputsOf({ query: "V" })).toEqual({ query: "V" })
    expect(startInputsOf({ input: { query: "V" }, appId: "a" })).toEqual({ query: "V" })
    expect(startInputsOf(null)).toBeNull()
    expect(startInputsOf({ input: null })).toBeNull()
    expect(startInputsOf(["input"])).toEqual(["input"])
  })

  it("tells a field named input from the inputs by the declared schema", () => {
    const declared = schema("input", "string", true)
    expect(startInputsOf({ input: "V", lang: "en" }, declared)).toEqual({ input: "V", lang: "en" })
    expect(startInputsOf({ input: { input: "V" }, source: "api" }, declared)).toEqual({
      input: "V",
    })
    // Neither reading fits, so the caller's own error is about its inputs.
    expect(startInputsOf({ input: {} }, declared)).toEqual({})
    expect(startInputsOf({ input: "V" }, schema("query", "string"))).toBe("V")
  })
})

describe("withStartInputs", () => {
  it("makes every input a field of the payload and keeps the level older workflows read", () => {
    const event = started({ input: { query: "V", source: "mine" }, source: "api", appId: "a" })
    expect(withStartInputs(event, workflowWith())).toEqual({
      ...event,
      payload: {
        input: { query: "V", source: "mine" },
        query: "V",
        source: "mine",
        appId: "a",
      },
    })
    // The event itself is what the run row records.
    expect(event.payload).toEqual({
      input: { query: "V", source: "mine" },
      source: "api",
      appId: "a",
    })
  })

  it("gives a field named input its own value", () => {
    const event = started({ input: { input: "V", lang: "en" } })
    expect(withStartInputs(event, workflowWith(schema("input", "string"))).payload).toEqual({
      input: "V",
      lang: "en",
    })
  })

  it("returns the event untouched when there is nothing to lift", () => {
    for (const payload of [{ query: "V" }, {}, null, "text", { input: "text" }, { input: [1] }]) {
      const event = started(payload)
      expect(withStartInputs(event, workflowWith())).toBe(event)
    }
    const webhook = started({ input: { query: "V" } }, "trigger.webhook")
    expect(withStartInputs(webhook, workflowWith())).toBe(webhook)
  })
})
