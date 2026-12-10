import { exportToJsonlPerMessage, exportToJsonlChat, enumerateBranchPaths } from "./index"
import type { StoredMessage } from "@cognia/agent-config-types"

function msg(
  id: string,
  role: StoredMessage["role"],
  text: string,
  extra: Partial<StoredMessage> = {}
): StoredMessage {
  return {
    id,
    sessionId: "s1",
    role,
    parts: [{ type: "text", text }] as StoredMessage["parts"],
    createdAt: Number(id.replace(/\D/g, "")) || 0,
    ...extra,
  }
}

describe("exportToJsonlPerMessage", () => {
  it("emits one JSON object per line in order", () => {
    const out = exportToJsonlPerMessage([msg("1", "user", "hi"), msg("2", "assistant", "yo")])
    const lines = out.split("\n")
    expect(lines).toHaveLength(2)
    expect(JSON.parse(lines[0])).toMatchObject({ id: "1", role: "user", createdAt: 1 })
    expect(JSON.parse(lines[1])).toMatchObject({ id: "2", role: "assistant" })
  })

  it("carries branch metadata and senderId when present", () => {
    const out = exportToJsonlPerMessage([
      msg("1", "assistant", "a", {
        senderId: "char_x",
        metadata: { branchGroupId: "g1", branchIndex: 2 },
      }),
    ])
    expect(JSON.parse(out)).toMatchObject({
      senderId: "char_x",
      branchGroupId: "g1",
      branchIndex: 2,
    })
  })

  it("collapses to the highest-index sibling when allBranches is false", () => {
    const msgs = [
      msg("1", "user", "q"),
      msg("2", "assistant", "v0", { metadata: { branchGroupId: "g", branchIndex: 0 } }),
      msg("3", "assistant", "v1", { metadata: { branchGroupId: "g", branchIndex: 1 } }),
    ]
    const out = exportToJsonlPerMessage(msgs, false)
    const lines = out.split("\n")
    expect(lines).toHaveLength(2)
    expect(JSON.parse(lines[1]).id).toBe("3")
  })

  it("keeps every sibling when allBranches is true", () => {
    const msgs = [
      msg("2", "assistant", "v0", { metadata: { branchGroupId: "g", branchIndex: 0 } }),
      msg("3", "assistant", "v1", { metadata: { branchGroupId: "g", branchIndex: 1 } }),
    ]
    expect(exportToJsonlPerMessage(msgs, true).split("\n")).toHaveLength(2)
  })
})

describe("enumerateBranchPaths", () => {
  it("returns the whole list as a single path when there are no groups", () => {
    const msgs = [msg("1", "user", "a"), msg("2", "assistant", "b")]
    expect(enumerateBranchPaths(msgs, true)).toEqual([msgs])
  })

  it("picks the highest-index sibling per group when allBranches is false", () => {
    const msgs = [
      msg("1", "user", "q"),
      msg("2", "assistant", "v0", { metadata: { branchGroupId: "g", branchIndex: 0 } }),
      msg("3", "assistant", "v1", { metadata: { branchGroupId: "g", branchIndex: 1 } }),
    ]
    const paths = enumerateBranchPaths(msgs, false)
    expect(paths).toHaveLength(1)
    expect(paths[0].map((m) => m.id)).toEqual(["1", "3"])
  })

  it("enumerates the cartesian product across groups when allBranches is true", () => {
    const msgs = [
      msg("1", "assistant", "a0", { metadata: { branchGroupId: "g1", branchIndex: 0 } }),
      msg("2", "assistant", "a1", { metadata: { branchGroupId: "g1", branchIndex: 1 } }),
      msg("3", "assistant", "b0", { metadata: { branchGroupId: "g2", branchIndex: 0 } }),
      msg("4", "assistant", "b1", { metadata: { branchGroupId: "g2", branchIndex: 1 } }),
    ]
    const paths = enumerateBranchPaths(msgs, true)
    // 2 × 2 = 4 distinct root→leaf paths.
    expect(paths).toHaveLength(4)
    for (const p of paths) expect(p).toHaveLength(2)
  })
})

describe("exportToJsonlChat", () => {
  it("emits one conversation line with role/content pairs", () => {
    const out = exportToJsonlChat([msg("1", "user", "hi"), msg("2", "assistant", "yo")])
    const parsed = JSON.parse(out)
    expect(parsed).toEqual({
      messages: [
        { role: "user", content: "hi" },
        { role: "assistant", content: "yo" },
      ],
    })
  })

  it("drops empty (tool-only) turns", () => {
    const toolOnly = msg("2", "assistant", "")
    toolOnly.parts = [{ type: "tool-foo" }] as unknown as StoredMessage["parts"]
    const out = exportToJsonlChat([msg("1", "user", "hi"), toolOnly])
    expect(JSON.parse(out).messages).toEqual([{ role: "user", content: "hi" }])
  })

  it("emits one line per path when allBranches is on", () => {
    const msgs = [
      msg("1", "user", "q"),
      msg("2", "assistant", "v0", { metadata: { branchGroupId: "g", branchIndex: 0 } }),
      msg("3", "assistant", "v1", { metadata: { branchGroupId: "g", branchIndex: 1 } }),
    ]
    const lines = exportToJsonlChat(msgs, true).split("\n")
    expect(lines).toHaveLength(2)
    expect(JSON.parse(lines[0]).messages.map((m: { content: string }) => m.content)).toEqual([
      "q",
      "v0",
    ])
    expect(JSON.parse(lines[1]).messages[1].content).toBe("v1")
  })
})

const cloudProvenance = {
  v: 1 as const,
  providerId: "google" as const,
  resourceKind: "doc" as const,
  resourceId: "abcdefghijklmnop1234",
  url: "https://docs.google.com/document/d/abcdefghijklmnop1234/edit",
  title: "Plan",
  fetchedAt: 1,
  completeness: { status: "complete" as const },
}
const injectedCloudProvenance = {
  ...cloudProvenance,
  accountId: "private-account",
  authorizationEpoch: "private-epoch",
  accountBinding: { accountId: "private-account" },
}
it("strips provenance from citation-free JSONL exports", () => {
  const exported = JSON.parse(
    exportToJsonlPerMessage([
      msg("1", "user", "", {
        parts: [{ type: "file", text: "body", remoteDocument: injectedCloudProvenance }] as never,
      }),
    ])
  )
  expect(exported.parts[0]).not.toHaveProperty("remoteDocument")
  expect(JSON.stringify(exported)).not.toMatch(/private-account|authorizationEpoch|accountBinding/)
})

describe("branch fidelity and options (F3 / F11)", () => {
  const branchedMessages = [
    msg("u1", "user", "original q", {
      metadata: { branchGroupId: "edit::u1", branchIndex: 0 },
    }),
    msg("a1", "assistant", "original a", {
      metadata: { branchOwnerId: "u1" },
    }),
    msg("u2", "user", "edited q", {
      metadata: { branchGroupId: "edit::u1", branchIndex: 1 },
    }),
    msg("a2", "assistant", "edited a", {
      metadata: { branchOwnerId: "u2" },
    }),
  ]

  it("exports the UI-selected branch instead of always picking newest, and excludes hidden follow-ups", () => {
    const raw = exportToJsonlPerMessage(branchedMessages, false, {
      activeBranchByGroup: { "edit::u1": "u1" },
      includeTimestamps: false,
    })
    const rows = raw.split("\n").map((line) => JSON.parse(line))
    expect(rows.map((r) => r.id)).toEqual(["u1", "a1"])
    expect(rows[0]).not.toHaveProperty("createdAt")
  })

  it("preserves branchOwnerId on full-branch per-message JSONL", () => {
    const rows = exportToJsonlPerMessage(branchedMessages, true)
      .split("\n")
      .map((line) => JSON.parse(line))
    expect(rows.find((r) => r.id === "a1")?.branchOwnerId).toBe("u1")
    expect(rows.find((r) => r.id === "a2")?.branchOwnerId).toBe("u2")
  })

  it("reports truncation metadata when allBranches exceeds the path limit", async () => {
    const { exportToJsonlChatWithMeta } = await import("./index")
    // 9 independent 2-way branch groups = 512 paths > 200 cap.
    const manyBranches = Array.from({ length: 9 }, (_, g) => [
      msg(`g${g}-a`, "assistant", `opt A ${g}`, {
        metadata: { branchGroupId: `g${g}`, branchIndex: 0 },
      }),
      msg(`g${g}-b`, "assistant", `opt B ${g}`, {
        metadata: { branchGroupId: `g${g}`, branchIndex: 1 },
      }),
    ]).flat()
    const res = exportToJsonlChatWithMeta(manyBranches, true)
    expect(res.truncatedPaths).toEqual({ emitted: 200, limit: 200 })
  })

  it("strips senderId from withheld rows and in anonymous JSONL mode (#3)", () => {
    const withheld = msg("1", "user", "[Withheld: personal content]", {
      senderId: "lark:ou_secret",
      metadata: {
        personalMarks: [{ person: { kind: "connector", ref: "ou_secret" }, source: "withheld" }],
      },
    })
    const normal = msg("2", "assistant", "hello", { senderId: "agent-internal" })

    const nonAnon = exportToJsonlPerMessage([withheld, normal], true)
      .split("\n")
      .map((line) => JSON.parse(line))
    expect(nonAnon[0]).not.toHaveProperty("senderId")
    expect(nonAnon[1].senderId).toBe("agent-internal")

    const anon = exportToJsonlPerMessage([withheld, normal], true, { anonymous: true })
      .split("\n")
      .map((line) => JSON.parse(line))
    expect(anon[0]).not.toHaveProperty("senderId")
    expect(anon[1]).not.toHaveProperty("senderId")
  })
})
