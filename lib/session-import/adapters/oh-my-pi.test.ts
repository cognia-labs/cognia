import {
  OH_MY_PI_SOURCE_ID,
  detectOhMyPiSession,
  ohMyPiSessionSource,
  parseOhMyPiSession,
  summarizeOhMyPiFile,
} from "./oh-my-pi"
import { piSessionSource } from "./pi"
import type { PickedSessionFile, SessionRef } from "../types"

const SAMPLE_OMP_JSONL = [
  JSON.stringify({ type: "title", title: "OMP refactor thread" }),
  JSON.stringify({
    type: "session",
    version: 3,
    id: "omp-sess-1",
    cwd: "/work/repo",
    timestamp: "2026-11-18T10:00:00.000Z",
    parentSession: "/Users/dev/.omp/agent/sessions/2026-11-18_parent-id.jsonl",
  }),
  JSON.stringify({
    type: "model_change",
    id: "e1",
    parentId: null,
    provider: "anthropic",
    modelId: "claude-sonnet-4",
    timestamp: "2026-11-18T10:00:01.000Z",
  }),
  JSON.stringify({
    type: "message",
    id: "e2",
    parentId: "e1",
    timestamp: "2026-11-18T10:00:02.000Z",
    message: { role: "user", content: "Check the build status" },
  }),
  JSON.stringify({
    type: "message",
    id: "e3",
    parentId: "e2",
    timestamp: "2026-11-18T10:00:03.000Z",
    message: {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "Inspecting build script" },
        { type: "toolCall", id: "call-1", name: "bash", arguments: { cmd: "pnpm test" } },
      ],
      usage: { input: 100, output: 20, cacheRead: 10, cost: { total: 0.01 } },
    },
  }),
  JSON.stringify({
    type: "message",
    id: "e4",
    parentId: "e3",
    timestamp: "2026-11-18T10:00:04.000Z",
    message: {
      role: "toolResult",
      toolCallId: "call-1",
      content: "All green",
      isError: false,
    },
  }),
  JSON.stringify({
    type: "message",
    id: "e5",
    parentId: "e4",
    timestamp: "2026-11-18T10:00:05.000Z",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "Tests passed." }],
    },
  }),
  // Alternate branch from e2
  JSON.stringify({
    type: "message",
    id: "e-alt",
    parentId: "e2",
    timestamp: "2026-11-18T10:00:03.500Z",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "Alternate branch answer." }],
    },
  }),
].join("\n")

describe("ohMyPiSessionSource", () => {
  it("resolves ompSessionDir alongside XDG and legacy fallbacks", () => {
    expect(ohMyPiSessionSource.scanRoots("")).toEqual([])
    expect(ohMyPiSessionSource.scanRoots("/home/u")).toEqual([
      "/home/u/.omp/agent/sessions",
      "/home/u/.local/share/omp/sessions",
    ])
    expect(
      ohMyPiSessionSource.scanRoots("/home/u", {
        claudeConfigDir: "",
        codexHome: "",
        opencodeConfigDir: "",
        opencodeDataDir: "",
        piAgentDir: "/home/u/.pi/agent",
        piSessionDir: "/home/u/.pi/agent/sessions",
        ompAgentDir: "/custom/omp",
        ompSessionDir: "/custom/omp/sessions",
        geminiDir: "",
        continueDir: "",
        cursorDir: "",
      })
    ).toEqual(["/custom/omp/sessions"])
    expect(
      ohMyPiSessionSource.scanRoots("/home/u", {
        claudeConfigDir: "",
        codexHome: "",
        opencodeConfigDir: "",
        opencodeDataDir: "",
        piAgentDir: "/home/u/.pi/agent",
        piSessionDir: "/home/u/.pi/agent/sessions",
        ompAgentDir: "/home/u/.omp/profiles/team/agent",
        ompSessionDir: "/xdg/data/omp/profiles/team/sessions",
        geminiDir: "",
        continueDir: "",
        cursorDir: "",
      })
    ).toEqual([
      "/xdg/data/omp/profiles/team/sessions",
      "/home/u/.omp/profiles/team/agent/sessions",
      "/home/u/.local/share/omp/profiles/team/sessions",
    ])
  })

  it("distinguishes .omp/ sessions from .pi/ sessions without shadowing", () => {
    const ompFile: PickedSessionFile = {
      name: "s1.jsonl",
      path: "/home/u/.omp/agent/sessions/s1.jsonl",
      content: SAMPLE_OMP_JSONL,
    }
    const piFile: PickedSessionFile = {
      name: "s2.jsonl",
      path: "/home/u/.pi/agent/sessions/s2.jsonl",
      content: JSON.stringify({
        type: "session",
        version: 3,
        id: "pi-1",
        cwd: "/work",
        timestamp: "2026-11-18T10:00:00.000Z",
      }),
    }

    expect(detectOhMyPiSession([ompFile])).toBe("match")
    expect(piSessionSource.detect([ompFile])).toBe("no")
    expect(detectOhMyPiSession([piFile])).toBe("no")
    expect(piSessionSource.detect([piFile])).toBe("match")
  })

  it("summarizes and parses OMP DAG transcripts with fork metadata, tools, and alternate branches", () => {
    const summary = summarizeOhMyPiFile(SAMPLE_OMP_JSONL, "/home/u/.omp/agent/sessions/s1.jsonl")
    expect(summary).toMatchObject({
      sourceId: OH_MY_PI_SOURCE_ID,
      ref: {
        sourceId: OH_MY_PI_SOURCE_ID,
        originalSessionId: "omp-sess-1",
      },
      title: "OMP refactor thread",
      cwd: "/work/repo",
    })

    const ref: SessionRef = {
      sourceId: OH_MY_PI_SOURCE_ID,
      originalSessionId: "omp-sess-1",
      locator: "/home/u/.omp/agent/sessions/s1.jsonl",
    }
    const imported = parseOhMyPiSession(ref, SAMPLE_OMP_JSONL)
    expect(imported.session.title).toBe("OMP refactor thread")
    expect(imported.session.model).toBe("anthropic/claude-sonnet-4")
    expect(imported.session.workingDir).toBe("/work/repo")
    expect(imported.session.importRuntimeBinding).toMatchObject({
      presetId: "oh-my-pi",
      nativeSessionId: "omp-sess-1",
      cwd: "/work/repo",
      resumeMethod: "api",
    })
    expect(imported.session.importRelation).toEqual({
      kind: "fork",
      parentNativeSessionId: "parent-id",
    })
    expect(imported.messages.length).toBeGreaterThanOrEqual(3)
    expect(imported.nested).toHaveLength(1)
    expect(imported.nested?.[0]?.session.importRelation).toEqual({
      kind: "branch",
      parentNativeSessionId: "omp-sess-1",
    })
    expect(imported.nested?.[0]?.session.importRuntimeBinding).toBeUndefined()
  })

  it("honours explicit activeLeafId and withholds unaddressable native resume bindings on archived branches", async () => {
    const dag = [
      JSON.stringify({ type: "title", title: "DAG test" }),
      JSON.stringify({
        type: "session",
        version: 3,
        id: "dag-1",
        cwd: "/repo",
        timestamp: "2026-11-18T10:00:00.000Z",
      }),
      JSON.stringify({
        type: "message",
        id: "root",
        parentId: null,
        timestamp: "2026-11-18T10:00:01.000Z",
        message: { role: "user", content: "Question" },
      }),
      JSON.stringify({
        type: "message",
        id: "abandoned",
        parentId: "root",
        timestamp: "2026-11-18T10:00:02.000Z",
        message: { role: "assistant", content: "Abandoned answer" },
      }),
      JSON.stringify({
        type: "message",
        id: "selected",
        parentId: "root",
        timestamp: "2026-11-18T10:00:03.000Z",
        message: { role: "assistant", content: "Selected answer" },
      }),
      JSON.stringify({
        type: "model_usage",
        id: "usage-1",
        parentId: "abandoned",
        activeLeafId: "selected",
        timestamp: "2026-11-18T10:00:04.000Z",
        usage: { input: 10, output: 2 },
      }),
    ].join("\n")

    const ref: SessionRef = {
      sourceId: OH_MY_PI_SOURCE_ID,
      originalSessionId: "dag-1",
      locator: "/home/u/.omp/agent/sessions/dag.jsonl",
    }
    const graph = await ohMyPiSessionSource.parseGraph!(ref, {
      home: "/home/u",
      fs: {
        exists: async () => false,
        readDir: async () => [],
        readTextFile: async () => dag,
        stat: async () => ({ size: dag.length, isFile: true }),
      },
    })
    expect(graph.nodes).toHaveLength(2)
    expect(graph.nodes[0]?.conversation.messages.at(-1)?.parts[0]).toMatchObject({
      type: "text",
      text: "Selected answer",
    })
    expect(graph.nodes[0]?.conversation.session.importRuntimeBinding?.nativeSessionId).toBe("dag-1")
    expect(graph.nodes[1]?.conversation.messages.at(-1)?.parts[0]).toMatchObject({
      type: "text",
      text: "Abandoned answer",
    })
    expect(graph.nodes[1]?.conversation.session.importRuntimeBinding).toBeUndefined()
    expect(graph.nodes[1]?.loss.losses).toContainEqual(
      expect.objectContaining({ path: "runtimeBinding.leafId", kind: "approximated" })
    )
  })

  it("handles /clear reset_boundary, unresolved/resolved blobs, hidden custom_message, role=custom, empty files, and continuationOf", async () => {
    const hash = "a".repeat(64)
    const rich = [
      JSON.stringify({ type: "title", title: "Rich OMP" }),
      JSON.stringify({
        type: "session",
        version: 3,
        id: "cont-1",
        cwd: "/repo",
        parentSession: "parent-id",
        continuationOf: "parent-id",
        additionalDirectories: ["/extra-repo"],
        timestamp: "2026-11-18T10:00:00.000Z",
      }),
      JSON.stringify({
        type: "message",
        id: "old",
        parentId: null,
        timestamp: "2026-11-18T10:00:01.000Z",
        message: { role: "user", content: "Before /clear" },
      }),
      JSON.stringify({
        type: "reset_boundary",
        id: "rb",
        parentId: "old",
        timestamp: "2026-11-18T10:00:02.000Z",
      }),
      JSON.stringify({
        type: "message",
        id: "after",
        parentId: "rb",
        timestamp: "2026-11-18T10:00:03.000Z",
        message: {
          role: "user",
          content: [
            { type: "text", text: "After /clear" },
            { type: "image", mimeType: "image/png", data: `blob:sha256:${hash}` },
          ],
        },
      }),
      JSON.stringify({
        type: "custom_message",
        id: "cm-hidden",
        parentId: "after",
        timestamp: "2026-11-18T10:00:04.000Z",
        customType: "synthetic",
        content: "Hidden extension context",
        display: false,
      }),
      JSON.stringify({
        type: "message",
        id: "hook-1",
        parentId: "cm-hidden",
        timestamp: "2026-11-18T10:00:05.000Z",
        message: { role: "custom", content: "Persisted hook message" },
      }),
    ].join("\n")

    const summary = summarizeOhMyPiFile(rich, "/home/u/.omp/agent/sessions/cont.jsonl")
    expect(summary).toMatchObject({
      messageCount: 3,
      relationKind: "continuation",
      parentNativeSessionId: "parent-id",
    })

    const ref: SessionRef = {
      sourceId: OH_MY_PI_SOURCE_ID,
      originalSessionId: "cont-1",
      locator: "/home/u/.omp/agent/sessions/cont.jsonl",
    }
    const graphUnresolved = await ohMyPiSessionSource.parseGraph!(ref, {
      home: "/home/u",
      fs: {
        exists: async () => false,
        readDir: async () => [],
        readTextFile: async () => rich,
        stat: async () => ({ size: rich.length, isFile: true }),
      },
    })
    const node = graphUnresolved.nodes[0]!
    expect(node.conversation.messages).toHaveLength(3)
    expect(node.conversation.messages[0]?.metadata?.contextCleared).toBe(true)
    expect(node.conversation.session.branchSeed?.content).not.toContain("Before /clear")
    expect(node.conversation.session.branchSeed?.content).toContain("After /clear")
    expect(
      node.conversation.messages[1]?.parts.find((p) => (p as { type: string }).type === "file")
    ).toBeUndefined()
    expect(node.conversation.messages[2]).toMatchObject({
      role: "system",
      parts: [expect.objectContaining({ type: "text", text: "Persisted hook message" })],
    })
    expect(node.conversation.session.importRelation).toMatchObject({
      kind: "continuation",
      parentNativeSessionId: "parent-id",
    })
    expect(node.loss.losses.map((l) => l.path)).toEqual(
      expect.arrayContaining([
        "header.additionalDirectories",
        "entries.image.blob",
        "entries.custom_message",
        "entries.reset_boundary",
      ])
    )

    // When blob store resolves the digest, the image materializes as a valid data URL.
    const graphResolved = await ohMyPiSessionSource.parseGraph!(ref, {
      home: "/home/u",
      fs: {
        exists: async () => false,
        readDir: async () => [],
        readTextFile: async () => rich,
        stat: async () => ({ size: rich.length, isFile: true }),
        readBlobBase64: async (blobPath) =>
          blobPath.endsWith(`/blobs/${hash}`) ? "aGVsbG8=" : null,
      },
    })
    expect(graphResolved.nodes[0]?.conversation.messages[1]?.parts).toContainEqual(
      expect.objectContaining({
        type: "file",
        url: "data:image/png;base64,aGVsbG8=",
      })
    )

    // Header/init/mode-only files yield null summary instead of 0-message picker rows.
    const initOnly = [
      JSON.stringify({ type: "session", version: 3, id: "empty-1", cwd: "/repo" }),
      JSON.stringify({ type: "session_init", id: "i1", parentId: null, task: "child" }),
      JSON.stringify({ type: "mode_change", id: "m1", parentId: "i1", mode: "plan" }),
    ].join("\n")
    expect(summarizeOhMyPiFile(initOnly, "/home/u/.omp/agent/sessions/empty.jsonl")).toBeNull()
  })
})
