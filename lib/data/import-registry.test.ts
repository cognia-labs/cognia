/** @jest-environment jsdom */
// Dispatcher / persistence tests for the chat-import surface.

import { setupDbTestFixture } from "@/lib/db/test-fixture"
import {
  ChatImportUnsupportedError,
  detectFormat,
  getAcceptedChatImportExtensions,
  importChatExport,
  applyImported,
  parseChatImportPayload,
  registerChatImporter,
  unregisterChatImporter,
  unregisterImportersByPlugin,
  __resetDynamicImportersForTesting,
} from "./import-registry"
import { getDb } from "@/lib/db/schema"
import type { ChatImporter } from "./importers/types"

const CHATGPT_FIXTURE = [
  {
    title: "Greetings",
    create_time: 1_700_000_000,
    current_node: "n2",
    mapping: {
      n1: {
        id: "n1",
        parent: null,
        children: ["n2"],
        message: {
          id: "n1",
          create_time: 1_700_000_001,
          author: { role: "user" },
          content: { content_type: "text", parts: ["Hello"] },
        },
      },
      n2: {
        id: "n2",
        parent: "n1",
        children: [],
        message: {
          id: "n2",
          create_time: 1_700_000_002,
          author: { role: "assistant" },
          content: { content_type: "text", parts: ["Hi back"] },
        },
      },
    },
  },
]

const CLAUDE_FIXTURE = [
  {
    uuid: "c1",
    name: "Test",
    chat_messages: [
      { uuid: "m1", sender: "human", text: "Hi" },
      { uuid: "m2", sender: "assistant", text: "Hello" },
    ],
  },
]

const restoreDb = setupDbTestFixture()
beforeEach(restoreDb)

/** What the first backup format wrote: the tables flat, next to a schema version. */
const V1_BACKUP = {
  schemaVersion: 1,
  exportedAt: 1_745_000_000_000,
  appVersion: "0.1.0",
  settings: { id: "singleton" },
  characters: [],
  skills: [],
  teams: [],
  promptPresets: [],
  mcpServers: [],
}

describe("detectFormat", () => {
  it("recognizes ChatGPT, Claude, Gemini, and Cognia v3", () => {
    expect(detectFormat(CHATGPT_FIXTURE)).toBe("chatgpt")
    expect(detectFormat(CLAUDE_FIXTURE)).toBe("claude")
    expect(
      detectFormat([{ header: "Bard", title: "Asked: hi", time: "2024-01-01T00:00:00Z" }])
    ).toBe("gemini")
    expect(detectFormat({ version: "3.0", manifest: {}, payload: {} })).toBe("cognia-v3")
    expect(detectFormat(V1_BACKUP)).toBe("cognia-v1")
    expect(detectFormat("nope")).toBe("unknown")
  })

  it("does not take a version number alone for a Cognia backup", () => {
    expect(detectFormat({ schemaVersion: 1 })).toBe("unknown")
    expect(detectFormat({ schemaVersion: 1, exportedAt: 1, messages: [] })).toBe("unknown")
    expect(detectFormat({ version: "3.0", title: "Another app" })).toBe("unknown")
  })

  it("lets the importer that knows a file decide before its version number does", async () => {
    const chat = { schemaVersion: 1, version: "3.0", app: "other", turns: ["hi"] }
    const importer: ChatImporter<typeof chat> = {
      format: "plugin:other-app",
      detect: (data): data is typeof chat => (data as typeof chat | null)?.app === "other",
      parse: async () => [],
    }
    registerChatImporter(importer)
    try {
      expect(detectFormat(chat)).toBe("plugin:other-app")
      // Both kinds of trait: the importer knows more about the file.
      expect(detectFormat({ ...V1_BACKUP, ...chat })).toBe("plugin:other-app")
      expect(detectFormat(V1_BACKUP)).toBe("cognia-v1")
    } finally {
      unregisterChatImporter(importer)
    }
  })
})

describe("importChatExport", () => {
  it("dispatches ChatGPT input to its parser", async () => {
    const result = await importChatExport(CHATGPT_FIXTURE)
    expect(result.format).toBe("chatgpt")
    expect(result.conversations).toHaveLength(1)
    expect(result.conversations[0].messages.map((m) => m.role)).toEqual(["user", "assistant"])
  })

  it("dispatches Claude input to its parser", async () => {
    const result = await importChatExport(CLAUDE_FIXTURE)
    expect(result.format).toBe("claude")
    expect(result.conversations).toHaveLength(1)
  })

  it("throws on unknown input", async () => {
    await expect(importChatExport({ random: 1 })).rejects.toBeInstanceOf(Error)
  })
})

describe("applyImported", () => {
  it("writes sessions and messages in a single transaction", async () => {
    const result = await importChatExport(CHATGPT_FIXTURE)
    const counts = await applyImported(result.conversations)
    expect(counts.sessions).toBe(1)
    expect(counts.messages).toBe(2)

    const db = getDb()
    expect(await db.sessions.count()).toBe(1)
    expect(await db.messages.count()).toBe(2)
  })

  it("returns zero counts for an empty input", async () => {
    expect(await applyImported([])).toEqual({ sessions: 0, messages: 0 })
  })
})

// ============================================================================
// §A-4 — runtime importer overlay (plugin contributions)
// ============================================================================

describe("dynamic importer overlay", () => {
  // A toy importer that only matches a unique sentinel object so we never
  // collide with the static formats. Each test provides a fresh function so
  // we can compare object identity in unregister() calls.

  type FakePayload = { __fake: true }
  function makeFakeImporter(): ChatImporter<FakePayload> {
    return {
      format: "fake-plugin-format" as never,
      detect: (data: unknown): data is FakePayload =>
        typeof data === "object" && data !== null && (data as { __fake?: boolean }).__fake === true,
      parse: async () => [],
    }
  }

  afterEach(() => {
    __resetDynamicImportersForTesting()
  })

  it("registerChatImporter makes a new format detectable", () => {
    const fake = makeFakeImporter()
    expect(detectFormat({ __fake: true })).toBe("unknown")
    registerChatImporter(fake, { pluginId: "plug" })
    expect(detectFormat({ __fake: true })).toBe("fake-plugin-format")
  })

  it("static REGISTRY wins when both static and dynamic detect the same input", () => {
    // A plugin that wrongly claims it can parse ChatGPT exports — the static
    // chatgpt importer still wins because it's iterated first.
    const greedy: ChatImporter<unknown> = {
      format: "fake-plugin-format" as never,
      detect: (_data: unknown): _data is unknown => true, // matches everything
      parse: async () => [],
    }
    registerChatImporter(greedy, { pluginId: "plug" })
    expect(detectFormat(CHATGPT_FIXTURE)).toBe("chatgpt")
  })

  it("unregisterChatImporter removes a single dynamic entry by reference", () => {
    const fake = makeFakeImporter()
    registerChatImporter(fake)
    expect(unregisterChatImporter(fake)).toBe(true)
    expect(detectFormat({ __fake: true })).toBe("unknown")
    // Idempotent: a second call returns false because nothing matched.
    expect(unregisterChatImporter(fake)).toBe(false)
  })

  it("unregisterImportersByPlugin removes only that plugin's importers", () => {
    const a = makeFakeImporter()
    const b = makeFakeImporter()
    const c = makeFakeImporter()
    registerChatImporter(a, { pluginId: "p1" })
    registerChatImporter(b, { pluginId: "p1" })
    registerChatImporter(c, { pluginId: "p2" })

    const removed = unregisterImportersByPlugin("p1")
    expect(removed).toBe(2)
    // p2's importer survives.
    expect(detectFormat({ __fake: true })).toBe("fake-plugin-format")
  })
})

describe("import-registry gaps closed", () => {
  afterEach(() => __resetDynamicImportersForTesting())

  it("routes importChatExport through detectFormat's backup classification", async () => {
    // These branches lived in `detectFormat` from the start but were dead:
    // `importChatExport` ran its own detection loop and never consulted it, so
    // a Cognia backup produced a generic "could not recognize" error.
    const v3 = importChatExport({ version: "3.0", manifest: {}, payload: {} })
    await expect(v3).rejects.toBeInstanceOf(ChatImportUnsupportedError)
    await expect(v3).rejects.toMatchObject({ reason: "cognia-backup", format: "cognia-v3" })

    await expect(importChatExport(V1_BACKUP)).rejects.toMatchObject({
      reason: "cognia-backup",
      format: "cognia-v1",
    })
  })

  it("classifies an encrypted backup envelope as encrypted, not unrecognized", async () => {
    await expect(
      importChatExport({
        version: "enc-v1",
        ciphertext: "…",
        kdf: { name: "PBKDF2", salt: "s", iterations: 1 },
      })
    ).rejects.toMatchObject({ reason: "encrypted" })
  })

  it("still reports a genuinely unknown payload as unrecognized", async () => {
    await expect(importChatExport({ random: 1 })).rejects.toMatchObject({
      reason: "unrecognized",
      format: "unknown",
    })
  })

  it("derives picker extensions from the registry including built-in json, jsonl, zip and plugin extensions", () => {
    expect(getAcceptedChatImportExtensions().sort()).toEqual(["json", "jsonl", "zip"])

    const slack: ChatImporter<{ slack: true }> = {
      format: "acme:slack",
      label: "Slack export",
      extensions: [".TXT", "log"],
      detect: (d): d is { slack: true } => (d as { slack?: boolean })?.slack === true,
      parse: async () => [],
    }
    registerChatImporter(slack, { pluginId: "acme" })
    expect(getAcceptedChatImportExtensions().sort()).toEqual(["json", "jsonl", "log", "txt", "zip"])
  })

  it("parseChatImportPayload falls back to raw text so non-JSON exports are reachable", async () => {
    expect(parseChatImportPayload('{"a":1}')).toEqual({ a: 1 })
    expect(parseChatImportPayload("# aider chat started at 2026")).toBe(
      "# aider chat started at 2026"
    )

    const text: ChatImporter<string> = {
      format: "acme:text",
      label: "Text log",
      extensions: ["txt"],
      detect: (d): d is string => typeof d === "string" && d.startsWith("# aider"),
      parse: async () => [],
    }
    registerChatImporter(text, { pluginId: "acme" })
    const result = await importChatExport(parseChatImportPayload("# aider chat started at 2026"))
    expect(result.format).toBe("acme:text")
  })

  it("a raw string never trips a built-in importer", () => {
    expect(detectFormat("[]")).toBe("unknown")
    expect(detectFormat("anything at all")).toBe("unknown")
  })

  it("unpacks a Cognia batch ZIP and merges multi-file ChatGPT shards (F4 / F10)", async () => {
    const { importChatExportFiles } = await import("./import-registry")
    const { default: JSZip } = await import("jszip")

    const zip = new JSZip()
    zip.file(
      "chat-1.json",
      JSON.stringify({
        version: "cognia-next-1.0",
        session: { id: "s-zip-1", title: "From ZIP 1", createdAt: 1000, updatedAt: 1000 },
        messages: [
          {
            id: "m1",
            sessionId: "s-zip-1",
            role: "user",
            parts: [{ type: "text", text: "Hello from zip" }],
            createdAt: 1000,
          },
        ],
      })
    )
    zip.file("readme.md", "# ignored markdown")
    const zipBytes = await zip.generateAsync({ type: "uint8array" })

    const zipResult = await importChatExportFiles([{ name: "cognia-batch.zip", bytes: zipBytes }])
    expect(zipResult.format).toBe("cognia-zip")
    expect(zipResult.conversations).toHaveLength(1)
    expect(zipResult.warnings).toEqual([{ code: "unsupported-zip-entries", count: 1 }])

    // Multi-file ChatGPT shards merge into a single preview.
    const shard = (id: string, title: string, text: string) =>
      JSON.stringify([
        {
          id,
          title,
          create_time: 1_700_000_000,
          current_node: "n1",
          mapping: {
            n1: {
              id: "n1",
              parent: null,
              children: [],
              message: { id: "n1", author: { role: "user" }, content: { parts: [text] } },
            },
          },
        },
      ])
    const shardsResult = await importChatExportFiles([
      { name: "conversations-000.json", content: shard("c-0", "Shard 0", "Hello 0") },
      { name: "conversations-001.json", content: shard("c-1", "Shard 1", "Hello 1") },
    ])
    expect(shardsResult.format).toBe("chatgpt")
    expect(shardsResult.conversations).toHaveLength(2)
  })

  it("rejects empty conversions with reason 'empty' instead of returning 0/0 (F27)", async () => {
    const { importChatExportFiles } = await import("./import-registry")
    const emptyClaude = JSON.stringify([
      {
        uuid: "c-empty",
        name: "Empty",
        chat_messages: [{ uuid: "m1", sender: "human", text: "" }],
      },
    ])
    await expect(
      importChatExportFiles([{ name: "conversations.json", content: emptyClaude }])
    ).rejects.toMatchObject({ reason: "empty", format: "claude" })
  })
})
