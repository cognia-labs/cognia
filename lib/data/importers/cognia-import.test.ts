import {
  collectMediaRefsFromMessages,
  detectCogniaJson,
  detectCogniaJsonl,
  parseCogniaJson,
  parseCogniaJsonl,
  stableImportId,
} from "./cognia-import"
import { exportToRichJSON } from "@/lib/export/text/rich-markdown"
import { exportToJsonlChat, exportToJsonlPerMessage } from "@/lib/export/jsonl"
import type { ChatSession, StoredMessage } from "@cognia/agent-config-types"

const SESSION: ChatSession = {
  id: "s-orig-1",
  title: "Native Round-Trip",
  kind: "direct",
  model: "claude-sonnet-4",
  systemPrompt: "Be concise.",
  activeBranchByGroup: { g1: "a1" },
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_050_000,
} as ChatSession

const MESSAGES: StoredMessage[] = [
  {
    id: "u1",
    sessionId: "s-orig-1",
    role: "user",
    parts: [{ type: "text", text: "Hello Cognia" }],
    createdAt: 1_700_000_001_000,
  },
  {
    id: "a1",
    sessionId: "s-orig-1",
    role: "assistant",
    parts: [
      { type: "text", text: "First reply" },
      {
        type: "file",
        url: "cognia-media:sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        mediaType: "image/png",
      },
    ],
    metadata: { branchGroupId: "g1", branchIndex: 0 },
    createdAt: 1_700_000_002_000,
  },
  {
    id: "a2",
    sessionId: "s-orig-1",
    role: "assistant",
    parts: [{ type: "text", text: "Second reply" }],
    metadata: { branchGroupId: "g1", branchIndex: 1, branchOwnerId: "u1" },
    createdAt: 1_700_000_003_000,
  },
] as StoredMessage[]

describe("cognia-import (F4)", () => {
  it("mints deterministic stable IDs from identical seeds", () => {
    expect(stableImportId("s_", "abc:123")).toBe(stableImportId("s_", "abc:123"))
    expect(stableImportId("s_", "abc:123")).not.toBe(stableImportId("s_", "abc:124"))
  })

  it("detects and round-trips Cognia single-session JSON (cognia-next-1.0)", async () => {
    const exported = JSON.parse(
      exportToRichJSON({
        session: SESSION,
        messages: MESSAGES,
        exportedAt: new Date("2026-12-01T00:00:00Z"),
      })
    )
    expect(detectCogniaJson(exported)).toBe(true)
    const parsed = await parseCogniaJson(exported, { projectId: "proj-target" })
    expect(parsed).toHaveLength(1)
    expect(parsed[0]!.session.id).toBe("s-orig-1")
    expect(parsed[0]!.session.title).toBe("Native Round-Trip")
    expect(parsed[0]!.session.projectId).toBe("proj-target")
    expect(parsed[0]!.session.activeBranchByGroup).toEqual({ g1: "a1" })
    expect(parsed[0]!.messages).toHaveLength(3)
    expect(parsed[0]!.messages[0]!.projectId).toBe("proj-target")

    const mediaRefs = collectMediaRefsFromMessages(parsed[0]!.messages)
    expect([...mediaRefs]).toEqual([
      "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    ])
  })

  it("drops the Host binding and source path of the device an export came from", async () => {
    const exported = JSON.parse(
      exportToRichJSON({ session: SESSION, messages: MESSAGES, exportedAt: new Date() })
    )
    // An export made before those fields were left out of it.
    exported.session.hostBinding = { origin: { kind: "remote", hostId: "a" }, workspaceRoot: "/a" }
    exported.session.importLocator = "/Users/other/.codex/sessions/a.jsonl"
    exported.session.sharingAttempt = { kind: "history", sharedSessionId: "room" }
    const { session } = (await parseCogniaJson(exported))[0]!
    expect(session.title).toBe(SESSION.title)
    expect(session).not.toHaveProperty("hostBinding")
    expect(session).not.toHaveProperty("importLocator")
    expect(session).not.toHaveProperty("sharingAttempt")
  })

  it("detects and round-trips per-message archival JSONL preserving branchOwnerId", async () => {
    const raw = exportToJsonlPerMessage(MESSAGES, true)
    expect(detectCogniaJsonl(raw)).toBe(true)
    const parsed = await parseCogniaJsonl(raw, { sourceFileName: "my-chat.jsonl" })
    expect(parsed).toHaveLength(1)
    expect(parsed[0]!.session.title).toBe("my-chat")
    expect(parsed[0]!.messages.map((m) => m.id)).toEqual(["u1", "a1", "a2"])
    expect(parsed[0]!.messages[2]!.metadata).toEqual({
      branchGroupId: "g1",
      branchIndex: 1,
      branchOwnerId: "u1",
      importSourceOwned: true,
    })
    // Deterministic across re-imports.
    const again = await parseCogniaJsonl(raw, { sourceFileName: "my-chat.jsonl" })
    expect(again[0]!.session.id).toBe(parsed[0]!.session.id)
  })

  it("detects and round-trips per-conversation chat JSONL and warns on malformed lines", async () => {
    const raw =
      exportToJsonlChat(MESSAGES, false, { activeBranchByGroup: { g1: "a1" } }) + "\n{bad-json"
    expect(detectCogniaJsonl(raw)).toBe(true)
    const parsed = await parseCogniaJsonl(raw, { sourceFileName: "interop.chat.jsonl" })
    expect(parsed).toHaveLength(1)
    expect(parsed[0]!.messages.map((m) => m.role)).toEqual(["user", "assistant"])
    expect(parsed[0]!.warnings).toEqual([{ code: "invalid-lines-skipped", count: 1 }])
  })
})
