// Smoke tests for the markdown / json / plaintext exporters. We focus on:
//   • the right sections appear in the markdown output
//   • the JSON exporter emits a stable shape
//   • plain-text strips formatting and includes role labels

import { useTranslations as englishTranslator } from "next-intl"
import { exportLabelsFrom } from "@/lib/export/labels"
import {
  exportToRichMarkdown,
  exportToRichJSON,
  exportToPlainText,
  type RichExportData,
} from "./rich-markdown"
import type { ChatSession, StoredMessage } from "@cognia/agent-config-types"
import { composeTurnText } from "@/lib/chat/prompt-preamble"

// The global next-intl mock resolves keys against the generated en.json.
const labels = exportLabelsFrom(englishTranslator("export.document"), "en")

const session: ChatSession = {
  id: "s1",
  title: "Test Conversation",
  kind: "direct",
  model: "claude-3.5-sonnet",
  workingDir: "/tmp",
  systemPrompt: "Be helpful",
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_500,
}

const messages: StoredMessage[] = [
  {
    id: "m1",
    sessionId: "s1",
    role: "user",
    parts: [{ type: "text", text: "What's 1+1?" }],
    createdAt: 1_700_000_000_000,
  },
  {
    id: "m2",
    sessionId: "s1",
    role: "assistant",
    parts: [
      { type: "reasoning", text: "Adding two integers." },
      { type: "text", text: "It's 2." },
    ],
    createdAt: 1_700_000_001_000,
    metadata: { usage: { input_tokens: 10, output_tokens: 5 } },
  },
  {
    id: "m3",
    sessionId: "s1",
    role: "assistant",
    parts: [
      {
        type: "tool-bash",
        toolCallId: "t1",
        state: "output-available",
        input: { command: "echo hi" },
        output: "hi",
      } as never,
    ],
    createdAt: 1_700_000_002_000,
  },
]

const data: RichExportData = {
  session,
  messages,
  labels,
  exportedAt: new Date("2024-01-01T12:00:00Z"),
}

describe("exportToRichMarkdown", () => {
  it("renders the title, metadata, and conversation sections", () => {
    const md = exportToRichMarkdown(data)
    expect(md).toContain("# Test Conversation")
    expect(md).toContain("## Conversation info")
    expect(md).toContain("## System prompt")
    expect(md).toContain("```\nBe helpful\n```")
    expect(md).toContain("👤 **You**")
    expect(md).toContain("🤖 **Assistant**")
    expect(md).toContain("It's 2.")
    expect(md).toContain("💭 Thinking")
  })

  it("collapses tool calls into a <details> block", () => {
    const md = exportToRichMarkdown(data)
    expect(md).toContain("🔧 Tool: Bash")
    expect(md).toContain("**Parameters:**")
    expect(md).toContain('"command": "echo hi"')
    expect(md).toContain("**Result:**")
  })

  it("hides metadata when includeMetadata is false", () => {
    const md = exportToRichMarkdown({ ...data, includeMetadata: false })
    expect(md).not.toContain("## Conversation info")
  })

  it("can include token usage details", () => {
    const md = exportToRichMarkdown({ ...data, includeTokens: true })
    expect(md).toContain("Token usage")
    expect(md).toContain("input_tokens")
  })
})

describe("exportToRichJSON", () => {
  it("emits a parseable JSON snapshot with statistics", () => {
    const json = exportToRichJSON(data)
    const parsed = JSON.parse(json)
    expect(parsed.version).toBe("cognia-next-1.0")
    expect(parsed.session.id).toBe("s1")
    expect(parsed.messages).toHaveLength(3)
    expect(parsed.statistics.totalMessages).toBe(3)
    expect(parsed.statistics.userMessages).toBe(1)
    expect(parsed.statistics.assistantMessages).toBe(2)
    expect(parsed.statistics.hasToolCalls).toBe(true)
  })

  it("leaves the Host binding and the source path out of the exported session", () => {
    const parsed = JSON.parse(
      exportToRichJSON({
        ...data,
        session: {
          ...session,
          hostBinding: { origin: { kind: "remote", hostId: "a" }, workspaceRoot: "/a/repo" },
          importLocator: "/Users/me/.codex/sessions/a.jsonl",
          sharingAttempt: {
            kind: "from-now",
            operation: "op",
            orgId: "o",
            workspaceId: "w",
            background: "x",
          },
        },
      })
    )
    expect(parsed.session.id).toBe("s1")
    expect(parsed.session).not.toHaveProperty("hostBinding")
    expect(parsed.session).not.toHaveProperty("importLocator")
    expect(parsed.session).not.toHaveProperty("sharingAttempt")
  })
})

describe("exportToPlainText", () => {
  it("includes role labels and strips formatting", () => {
    const text = exportToPlainText(data)
    expect(text).toContain("Test Conversation")
    expect(text).toContain("[You]")
    expect(text).toContain("[Assistant]")
    expect(text).toContain("What's 1+1?")
    expect(text).toContain("It's 2.")
    expect(text).not.toContain("```")
  })
})

describe("the composer's context envelope", () => {
  it("is folded in markdown and omitted from plain text, never printed as the user's words", () => {
    const { text } = composeTurnText(
      "typed words",
      [{ kind: "references", text: "SECRET SNAPSHOT" }],
      { nonce: "abcdef0123" }
    )
    const envelopeData: RichExportData = {
      session,
      messages: [
        {
          id: "u-env",
          sessionId: "s1",
          role: "user",
          parts: [{ type: "text", text }],
          createdAt: 1_700_000_000_000,
        },
      ],
      labels,
      exportedAt: data.exportedAt,
    }

    // A transcript export is a record of the conversation, so the context the
    // question was asked about is kept — but folded and labelled, never mixed
    // into what the user typed. The nonce tags are wire format and stay out.
    const md = exportToRichMarkdown(envelopeData)
    const open = md.indexOf("<details><summary>📎 Attached context</summary>")
    const close = md.indexOf("</details>", open)
    expect(open).toBeGreaterThanOrEqual(0)
    expect(close).toBeGreaterThan(open)

    const folded = md.slice(open, close)
    expect(folded).toContain("SECRET SNAPSHOT")
    expect(folded).not.toContain("typed words")
    expect(md.slice(close)).toContain("typed words")
    expect(md.split("SECRET SNAPSHOT")).toHaveLength(2)
    expect(md).not.toContain("cognia_context_")

    // Plain text is the diffing/pasting format: there is no fold to tuck a
    // document into, so it is left out — with a marker, not silently.
    const plain = exportToPlainText(envelopeData)
    expect(plain).toContain("[attached context omitted]")
    expect(plain).toContain("typed words")
    expect(plain).not.toContain("SECRET SNAPSHOT")
    expect(plain).not.toContain("cognia_context_")
  })
})

describe("exportToRichMarkdown — additional rendering branches", () => {
  it("renders the system role label", () => {
    const md = exportToRichMarkdown({
      session,
      messages: [
        {
          id: "sys",
          sessionId: "s1",
          role: "system",
          parts: [{ type: "text", text: "rules" }],
          createdAt: 1_700_000_000_000,
        },
      ],
      labels,
      exportedAt: data.exportedAt,
    })
    expect(md).toContain("⚙️ **System**")
  })

  it("falls back to bold for custom roles", () => {
    const md = exportToRichMarkdown({
      session,
      messages: [
        {
          id: "tool",
          sessionId: "s1",
          role: "tool" as never,
          parts: [{ type: "text", text: "ok" }],
          createdAt: 1_700_000_000_000,
        },
      ],
      labels,
      exportedAt: data.exportedAt,
    })
    expect(md).toContain("**tool**")
  })

  it("renders tool errorText into an Error block", () => {
    const md = exportToRichMarkdown({
      session,
      messages: [
        {
          id: "te",
          sessionId: "s1",
          role: "assistant",
          parts: [
            {
              type: "tool-broken",
              toolCallId: "t",
              state: "output-error",
              errorText: "boom!",
            } as never,
          ],
          createdAt: 1_700_000_000_000,
        },
      ],
      labels,
      exportedAt: data.exportedAt,
    })
    expect(md).toContain("**Error:**")
    expect(md).toContain("> ❌ boom!")
  })

  it("renders dynamic-tool with a plain 'tool' label and string output", () => {
    const md = exportToRichMarkdown({
      session,
      messages: [
        {
          id: "dt",
          sessionId: "s1",
          role: "assistant",
          parts: [
            {
              type: "dynamic-tool",
              toolCallId: "dt-1",
              state: "output-available",
              input: { x: 1 },
              output: "raw text output",
            } as never,
          ],
          createdAt: 1_700_000_000_000,
        },
      ],
      labels,
      exportedAt: data.exportedAt,
    })
    // Output should be rendered without the `safeJSON` wrap because it's a string.
    expect(md).toContain("raw text output")
    expect(md).toContain("🔧 Tool: Tool")
  })

  it("renders file parts with and without a download URL", () => {
    const md = exportToRichMarkdown({
      session,
      messages: [
        {
          id: "f1",
          sessionId: "s1",
          role: "user",
          parts: [
            { type: "file", url: "https://files/a.png", filename: "a.png" } as never,
            { type: "file", filename: "noLink.txt" } as never,
            { type: "file", mediaType: "image/png" } as never, // filename absent
          ],
          createdAt: 1_700_000_000_000,
        },
      ],
      labels,
      exportedAt: data.exportedAt,
    })
    expect(md).toContain("![a.png](https://files/a.png)")
    expect(md).toContain("📎 noLink.txt")
    expect(md).toContain("📎 image/png")
  })

  it("renders source-url and source-document parts", () => {
    const md = exportToRichMarkdown({
      session,
      messages: [
        {
          id: "src",
          sessionId: "s1",
          role: "assistant",
          parts: [
            { type: "source-url", url: "https://docs/x", title: "X" } as never,
            { type: "source-url", url: "https://docs/y" } as never, // no title
            { type: "source-document", title: "Spec" } as never,
            { type: "source-document", mediaType: "application/pdf" } as never,
            { type: "source-document" } as never, // both undefined
          ],
          createdAt: 1_700_000_000_000,
        },
      ],
      labels,
      exportedAt: data.exportedAt,
    })
    expect(md).toContain("🔗 [X](https://docs/x)")
    expect(md).toContain("🔗 [https://docs/y](https://docs/y)")
    expect(md).toContain("📄 Spec")
    expect(md).toContain("📄 application/pdf")
    expect(md).toContain("📄 Source")
  })

  it("step-start and unknown parts produce no output", () => {
    const md = exportToRichMarkdown({
      session,
      messages: [
        {
          id: "u1",
          sessionId: "s1",
          role: "user",
          parts: [{ type: "step-start" } as never, { type: "data-something" } as never],
          createdAt: 1_700_000_000_000,
        },
      ],
      labels,
      exportedAt: data.exportedAt,
    })
    // Section is rendered but is empty between role label and the next message.
    expect(md).toContain("👤 **You**")
  })

  it("safeJSON falls back to String() when the input is non-serializable", () => {
    const cyclic: Record<string, unknown> = { a: 1 }
    cyclic.self = cyclic
    const md = exportToRichMarkdown({
      session,
      messages: [
        {
          id: "cy",
          sessionId: "s1",
          role: "assistant",
          parts: [
            {
              type: "tool-cyclic",
              toolCallId: "c",
              state: "output-available",
              input: cyclic,
            } as never,
          ],
          createdAt: 1_700_000_000_000,
        },
      ],
      labels,
      exportedAt: data.exportedAt,
    })
    expect(md).toContain("[object Object]")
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
it("re-parses provenance in rich JSON, which already carries citation metadata", () => {
  const exported = JSON.parse(
    exportToRichJSON({
      ...data,
      messages: [
        {
          ...data.messages[0],
          parts: [{ type: "file", text: "body", remoteDocument: injectedCloudProvenance }] as never,
          metadata: { mentions: [{ kind: "doc", id: "google:doc" }] },
        },
      ],
    })
  )
  expect(exported.messages[0].parts[0].remoteDocument).toEqual(cloudProvenance)
  expect(JSON.stringify(exported)).not.toMatch(/private-account|authorizationEpoch|accountBinding/)
})

it("writes a representation or a note for every part instead of dropping it (D11)", () => {
  const cards: StoredMessage = {
    id: "m-cards",
    sessionId: "s1",
    role: "assistant",
    parts: [
      { type: "a2ui", surfaceId: "s", content: "{}", source: "codeblock" },
      { type: "artifact", artifactId: "a", title: "Plan", kind: "document" },
      { type: "canvas", canvasId: "c", title: "Notes" },
      { type: "subagent", name: "Scout", status: "completed", summary: "Mapped the repo." },
      {
        type: "sources",
        sources: [{ id: "1", title: "Spec", url: "https://spec.test", origin: "cognia-web" }],
      },
      { type: "data-widget" },
      { type: "step-start" },
    ] as never,
    createdAt: 1_700_000_003_000,
  }
  const md = exportToRichMarkdown({ ...data, messages: [cards] })
  expect(md).toContain("Interactive surface — not exported")
  expect(md).toContain("Artifact (document): Plan")
  expect(md).toContain("Canvas: Notes")
  expect(md).toContain("Subagent Scout (completed)")
  expect(md).toContain("> Mapped the repo.")
  expect(md).toContain("- [Spec](https://spec.test)")
  expect(md).toContain("data-widget part — not exported")

  const text = exportToPlainText({ ...data, messages: [cards] })
  expect(text).toContain("[Artifact (document): Plan]")
  expect(text).toContain("[data-widget part — not exported]")
})

it("writes every heading and role from the labels it is given", () => {
  const md = exportToRichMarkdown({
    ...data,
    labels: { ...labels, conversation: "对话", role: (role) => `«${role}»` },
  })
  expect(md).toContain("## 对话")
  expect(md).toContain("👤 **«user»**")
})

describe("export options accuracy (F11)", () => {
  it("omits systemPrompt, timestamps, and metadata in Markdown/JSON/Text when toggled off", () => {
    const richSession = {
      ...session,
      systemPrompt: "TOP_SECRET_SYSTEM_PROMPT",
      workingDir: "/private/workspace",
      projectId: "proj-secret",
    }
    const richMessages = [
      {
        ...data.messages[0],
        metadata: { usage: { inputTokens: 100, outputTokens: 200 }, custom: "x" },
      },
    ]

    const md = exportToRichMarkdown({
      session: richSession,
      messages: richMessages,
      labels,
      exportedAt: data.exportedAt,
      includeMetadata: false,
      includeTimestamps: false,
      includeTokens: false,
    })
    expect(md).not.toContain("TOP_SECRET_SYSTEM_PROMPT")
    expect(md).not.toContain("/private/workspace")
    expect(md).not.toContain("<sub>")
    expect(md).not.toContain("Exported from Cognia")

    const json = JSON.parse(
      exportToRichJSON({
        session: richSession,
        messages: richMessages,
        exportedAt: data.exportedAt,
        includeMetadata: false,
        includeTimestamps: false,
        includeTokens: false,
      })
    )
    expect(json).not.toHaveProperty("exportedAt")
    expect(json).not.toHaveProperty("statistics")
    expect(json.session).not.toHaveProperty("workingDir")
    expect(json.session).not.toHaveProperty("systemPrompt")
    expect(json.session).not.toHaveProperty("createdAt")
    expect(json.messages[0]).not.toHaveProperty("createdAt")
    expect(json.messages[0]?.metadata).toBeUndefined()

    const plain = exportToPlainText({
      session: richSession,
      messages: richMessages,
      labels,
      exportedAt: data.exportedAt,
      includeTimestamps: false,
    })
    expect(plain).toContain("[You]\n")
    expect(plain).not.toContain(new Date(richMessages[0].createdAt).toLocaleString())
  })

  it("strips senderId, senderKind, and connector personalMarks from withheld messages and anonymous JSON (#3)", () => {
    const withheldMessage = {
      id: "m-withheld",
      sessionId: "s1",
      role: "user" as const,
      senderId: "lark:ou_connector_999",
      senderKind: "human" as const,
      parts: [{ type: "text" as const, text: "[Withheld: personal content of person abc]" }],
      createdAt: 1_700_000_000_000,
      metadata: {
        personalMarkVersion: 1,
        personalMarks: [
          {
            person: { kind: "connector", adapterId: "lark", ref: "ou_connector_999" },
            source: "withheld",
            markedAt: 1,
          },
        ],
      },
    }

    for (const includeMetadata of [true, false]) {
      const parsed = JSON.parse(
        exportToRichJSON({
          session: {
            ...session,
            platformBinding: { adapterId: "lark", userId: "ou_999" },
          } as never,
          messages: [withheldMessage as never],
          exportedAt: data.exportedAt,
          includeMetadata,
          anonymous: true,
        })
      )
      expect(parsed.messages[0]).not.toHaveProperty("senderId")
      expect(parsed.messages[0]).not.toHaveProperty("senderKind")
      expect(parsed.messages[0]?.metadata).toBeUndefined()
      expect(JSON.stringify(parsed)).not.toContain("ou_connector_999")
      expect(JSON.stringify(parsed)).not.toContain("platformBinding")
    }

    // Even without explicit anonymous:true, withheld placeholders never leak senderId or personalMarks.
    const defaultParsed = JSON.parse(
      exportToRichJSON({
        session,
        messages: [withheldMessage as never],
        exportedAt: data.exportedAt,
        includeMetadata: true,
      })
    )
    expect(defaultParsed.messages[0]).not.toHaveProperty("senderId")
    expect(defaultParsed.messages[0]?.metadata).toBeUndefined()
    expect(JSON.stringify(defaultParsed)).not.toContain("ou_connector_999")
  })
})
