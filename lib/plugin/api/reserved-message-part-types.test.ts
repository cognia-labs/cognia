import { isReservedMessagePartType } from "./reserved-message-part-types"

describe("isReservedMessagePartType", () => {
  it("blocks empty types, reserved prefixes, and all host-owned exact types including dynamic-tool", () => {
    expect(isReservedMessagePartType("")).toBe(true)
    expect(isReservedMessagePartType("dynamic-tool")).toBe(true)
    expect(isReservedMessagePartType("tool-bash")).toBe(true)
    expect(isReservedMessagePartType("text")).toBe(true)
    expect(isReservedMessagePartType("reasoning")).toBe(true)
    expect(isReservedMessagePartType("file")).toBe(true)
    expect(isReservedMessagePartType("a2ui")).toBe(true)
    expect(isReservedMessagePartType("subagent")).toBe(true)
    expect(isReservedMessagePartType("agent-team-dispatch")).toBe(true)
    expect(isReservedMessagePartType("artifact")).toBe(true)
    expect(isReservedMessagePartType("sources")).toBe(true)
    expect(isReservedMessagePartType("canvas")).toBe(true)
  })

  it("allows plugin-prefixed custom part types", () => {
    expect(isReservedMessagePartType("plugin:acme:chart")).toBe(false)
    expect(isReservedMessagePartType("acme-widget")).toBe(false)
  })
})
