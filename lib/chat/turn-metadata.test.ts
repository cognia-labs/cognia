import { turnMetadataSendOptions } from "./turn-metadata"

it("carries the interrupted user-turn anchor through every composer host", () => {
  expect(turnMetadataSendOptions({ continuationOf: "u1" })).toEqual({ continuationOf: "u1" })
})

describe("turnMetadataSendOptions", () => {
  it("omits absent fields so a spread adds no undefined keys", () => {
    expect(turnMetadataSendOptions(undefined)).toEqual({})
    expect(turnMetadataSendOptions({})).toEqual({})
    expect(Object.keys(turnMetadataSendOptions({ webSearchContext: undefined }))).toEqual([])
  })

  it("forwards the web-search context and the reply reference as given", () => {
    const webSearchContext = { provider: "tavily", results: [] }
    const replyTo = { messageId: "m1", preview: "p" }
    expect(turnMetadataSendOptions({ webSearchContext, replyTo })).toEqual({
      webSearchContext,
      replyTo,
    })
  })
})

it("carries the picked room members only when there are any (ADR-0177 batch 3)", () => {
  expect(turnMetadataSendOptions({ targetMemberIds: ["a", "b"] })).toEqual({
    targetMemberIds: ["a", "b"],
  })
  expect(turnMetadataSendOptions({ targetMemberIds: [] })).toEqual({})
})

it("carries the preamble summary and the turn's citations when present", () => {
  const promptPreamble = { sections: ["references" as const], references: [] }
  const citations = [{ kind: "entity" as const, id: "issue:i1", label: "Bug" }]
  expect(turnMetadataSendOptions({ promptPreamble, citations })).toEqual({
    promptPreamble,
    citations,
  })
  expect(turnMetadataSendOptions({ citations: [] })).toEqual({})
})

it("carries the addressed route under the send path's name, and only when set", () => {
  const route = {
    target: { kind: "runtime" as const, runtime: "codex" as const },
    handle: "codex",
    label: "codex",
  }
  expect(turnMetadataSendOptions({ route })).toEqual({ turnRoute: route })
  expect("turnRoute" in turnMetadataSendOptions({})).toBe(false)
})

it("carries the turn's team file inputs only when there are any (ADR-0262 S6)", () => {
  const teamFileInputs = [
    {
      workspaceId: "ws_1",
      workspaceName: "Design",
      entryId: "tfe_1",
      versionId: "tfv_1",
      path: "a.csv",
      byteLength: 1,
      sha256: "a".repeat(64),
      mediaType: "text/csv",
    },
  ]
  expect(turnMetadataSendOptions({ teamFileInputs })).toEqual({ teamFileInputs })
  expect(turnMetadataSendOptions({ teamFileInputs: [] })).toEqual({})
})

it("carries the turn's pinned desktop controls only when there are any", () => {
  const desktopElements = [
    {
      referenceId: "r1",
      reference: {
        platform: "macos" as const,
        app: { pid: 42, name: "Mail" },
        window: { title: "Inbox" },
        isWindow: false,
        role: "AXButton",
        name: "Send",
        bounds: { x: 1, y: 2, width: 3, height: 4 },
        locator: "ael1:abc",
        fingerprint: "6f131ffc4056fe1b",
        capturedAt: 5,
      },
    },
  ]
  expect(turnMetadataSendOptions({ desktopElements })).toEqual({ desktopElements })
  expect(turnMetadataSendOptions({ desktopElements: [] })).toEqual({})
})

it("carries the follow-up intent picked for a message sent during a running turn", () => {
  expect(turnMetadataSendOptions({ followUpIntent: "queue" })).toEqual({ followUpIntent: "queue" })
  expect(turnMetadataSendOptions({ followUpIntent: "steer" })).toEqual({ followUpIntent: "steer" })
  expect(turnMetadataSendOptions({})).toEqual({})
})
