import type { Logger } from "@cognia/logging"
import { LOG_VALUE_MAX_CHARS } from "@cognia/logging/truncate"
import { createAgentLogger } from "./agent-logger"

function target() {
  return {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  }
}

describe("createAgentLogger", () => {
  it("bounds oversized top-level strings before they reach the logging core", () => {
    const sink = target()
    const logger = createAgentLogger(sink as unknown as Logger)
    const huge = "E".repeat(LOG_VALUE_MAX_CHARS + 4096)
    logger.debug("stderr", { data: huge, code: 3 })
    const forwarded = sink.debug.mock.calls[0][1] as { data: string; code: number }
    expect(forwarded.data.length).toBeLessThan(huge.length)
    expect(forwarded.data).toContain("chars truncated")
    expect(forwarded.code).toBe(3)
  })

  it("passes small entries through untouched and forwards every level with proper 3-arg error()", () => {
    const sink = target()
    const logger = createAgentLogger(sink as unknown as Logger)
    const data = { name: "Codex", nested: { text: "kept as is" } }
    const boom = new Error("boom")
    logger.info("connected", data)
    logger.warn("warned")
    logger.error("failed", { error: boom, agentId: "codex-1" })
    expect(sink.info).toHaveBeenCalledWith("connected", data)
    expect(sink.info.mock.calls[0][1]).toBe(data)
    expect(sink.warn).toHaveBeenCalledWith("warned", undefined)
    expect(sink.error).toHaveBeenCalledWith("failed", boom, { agentId: "codex-1" })
  })

  it("recursively bounds nested strings and guards circular objects", () => {
    const sink = target()
    const logger = createAgentLogger(sink as unknown as Logger)
    const huge = "Z".repeat(LOG_VALUE_MAX_CHARS + 1024)
    const cyclic: Record<string, unknown> = { nested: { output: huge } }
    cyclic.self = cyclic
    logger.warn("nested burst", cyclic)
    const forwarded = sink.warn.mock.calls[0][1] as {
      nested: { output: string }
      self: unknown
    }
    expect(forwarded.nested.output).toContain("chars truncated")
    expect(forwarded.self).toBe("[Circular]")
  })
})
