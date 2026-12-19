import {
  runOfficialAcpSdkHarness,
  runRealAcpClientSdkConformance,
} from "./acp-sdk-conformance-harness"

describe("official ACP SDK conformance harness", () => {
  it("validates bidirectional requests, notifications, and responses", async () => {
    const transcript = await runOfficialAcpSdkHarness()
    expect(transcript).toMatchObject({
      protocolVersion: 1,
      sessionId: "sdk-harness-session",
      stopReason: "end_turn",
    })
    expect(transcript.updates).toEqual([
      {
        sessionUpdate: "agent_message_chunk",
        messageId: "message-1",
        content: { type: "text", text: "conformant" },
      },
    ])
    expect(transcript.permissionRequests[0]).toMatchObject({
      sessionId: "sdk-harness-session",
      toolCall: { toolCallId: "tool-1", kind: "read" },
    })
  })

  it("validates Cognia's real AcpClientAdapter wire frames against the official SDK v1.38 Zod parsers", async () => {
    const transcript = await runRealAcpClientSdkConformance()
    expect(transcript).toMatchObject({
      protocolVersion: 1,
      sessionId: "conformance-1",
      receivedSystemPromptMode: "append",
      receivedTitle: "Conformance Run",
      authStatusState: "authenticated",
      terminalOutputExitStatus: null,
    })
    expect(transcript.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "tool_use_start",
          toolName: "read_file",
          title: "Read README",
        }),
        expect.objectContaining({
          type: "plan_update",
          kind: "markdown",
          path: "/repo/PLAN.md",
        }),
        expect.objectContaining({ type: "done", success: true }),
      ])
    )
  })
})
