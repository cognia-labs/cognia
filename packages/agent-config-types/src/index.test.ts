// Most of this module is type-only (interfaces, type aliases). The single
// runtime export is `DEFAULT_BACKUP_AUTO_SCHEDULE`, so we sanity-check its
// shape so the file isn't excluded from the coverage corpus.

import { DEFAULT_BACKUP_AUTO_SCHEDULE, isPluginToolExecEvent } from "./index"
import type { AppSettings, ClaudeEvent, SendContentBlock, SendOptions } from "./index"
import type { RuntimeSurfaceDigestInput } from "@cognia/agent-contracts/session-operations"

describe("AppSettings outbound categories", () => {
  it("carries integration's independent shadow/enforce switch", () => {
    const modes: NonNullable<
      NonNullable<AppSettings["agentPermissions"]>["outboundAuthorizationByCategory"]
    > = {
      github: "enforce",
      browser: "shadow",
      integration: "enforce",
    }
    expect(modes.integration).toBe("enforce")
    expect(modes.browser).toBe("shadow")
  })
})

describe("SendContentBlock", () => {
  it("accepts text, image, and document base64 blocks", () => {
    const blocks: SendContentBlock[] = [
      { type: "text", text: "hi" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
      {
        type: "document",
        source: { type: "base64", media_type: "application/pdf", data: "JVBER" },
      },
    ]
    const doc = blocks[2]
    expect(doc.type).toBe("document")
    if (doc.type === "document") {
      expect(doc.source.media_type).toBe("application/pdf")
    }
  })
})

describe("PluginToolExecEvent", () => {
  it("is narrowed by isPluginToolExecEvent and excluded otherwise", () => {
    const evt: ClaudeEvent = {
      type: "plugin_tool_exec",
      sessionId: "s1",
      toolUseId: "t1",
      name: "mcp__cognia-plugin-tools__sandbox_bash",
      args: { command: "echo hi" },
      sandboxRuntimeRef: "sandbox-runtime:type-test",
    }
    expect(isPluginToolExecEvent(evt)).toBe(true)
    if (isPluginToolExecEvent(evt)) {
      expect(evt.sandboxRuntimeRef).toBe("sandbox-runtime:type-test")
    }
    const other: ClaudeEvent = { type: "ready" } as ClaudeEvent
    expect(isPluginToolExecEvent(other)).toBe(false)
  })
})

describe("SendOptions", () => {
  it("carries only a host deadline and bounded verification policy, without a permission grant", () => {
    const options: SendOptions = {
      verificationBudget: { startedAtEpochMs: 1000, deadlineEpochMs: 361_000, maxBatchMs: 15_000 },
    }
    expect(JSON.parse(JSON.stringify(options))).toEqual(options)
    expect(options.verificationBudget?.deadlineEpochMs).toBe(361_000)
  })
  it("carries the immutable sandbox runtime reference on the host envelope", () => {
    const options: SendOptions = { sandboxRuntimeRef: "sandbox-runtime:send" }
    expect(options.sandboxRuntimeRef).toBe("sandbox-runtime:send")
  })
})

describe("DEFAULT_BACKUP_AUTO_SCHEDULE", () => {
  it("exposes the documented defaults", () => {
    expect(DEFAULT_BACKUP_AUTO_SCHEDULE.enabled).toBe(false)
    expect(DEFAULT_BACKUP_AUTO_SCHEDULE.intervalDays).toBe(7)
    expect(DEFAULT_BACKUP_AUTO_SCHEDULE.retainCount).toBe(5)
    expect(DEFAULT_BACKUP_AUTO_SCHEDULE.dirPath).toBeUndefined()
  })

  it("intervalDays sits inside the documented 1..30 range", () => {
    expect(DEFAULT_BACKUP_AUTO_SCHEDULE.intervalDays).toBeGreaterThanOrEqual(1)
    expect(DEFAULT_BACKUP_AUTO_SCHEDULE.intervalDays).toBeLessThanOrEqual(30)
  })
})

it("carries a provider refusal code and cap reset on terminal events", () => {
  const event: ClaudeEvent = {
    type: "session_ended",
    sessionId: "person-session",
    error: "member_usage_cap_reached",
    code: "member_usage_cap_reached",
    resetAt: 123,
  }
  expect(event).toMatchObject({ code: "member_usage_cap_reached", resetAt: 123 })
})

// `runtimeSurfaceDigest` takes its own input shape, which every caller fills
// with send options. It read `disallowedToolPatterns`, a name no send option
// carries, so MCP deny globs never reached the digest; this fails to
// type-check when an input names a field send options do not have.
it("reads every runtime surface digest input under a send option's own name", () => {
  const everyInputIsASendOption: [
    Exclude<keyof RuntimeSurfaceDigestInput, keyof SendOptions>,
  ] extends [never]
    ? true
    : false = true
  expect(everyInputIsASendOption).toBe(true)
})

it("uses the shared dictation settings type while tolerating legacy rows without a binding", () => {
  type Shared = import("@cognia/plugin-contract/types/agent-config/index").AppSettings
  const legacy: Shared["dictation"] = { source: "provider", allowUpload: true }
  const granted: AppSettings["dictation"] = { ...legacy, uploadBinding: "endpoint" }
  expect(legacy.uploadBinding).toBeUndefined()
  expect(granted.uploadBinding).toBe("endpoint")
})
