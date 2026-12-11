// Parser for Claude.ai's `conversations.json` export.
//
// Each conversation has a flat `chat_messages` array — much simpler than
// ChatGPT's tree. Roles are `human` / `assistant`; we map `human` → `user`.

import type { ChatImportOptions, ChatImportWarning, ImportedConversation } from "./types"
import type { ChatSession, StoredMessage } from "@cognia/agent-config-types"
import { stableImportId } from "./cognia-import"

interface ClaudeConversation {
  uuid: string
  name?: string
  created_at?: string
  updated_at?: string
  chat_messages: ClaudeMessage[]
}

interface ClaudeContentBlock {
  type: string
  text?: string
  thinking?: string
}

interface ClaudeMessage {
  uuid: string
  text?: string
  sender: "human" | "assistant" | string
  created_at?: string
  updated_at?: string
  content?: ClaudeContentBlock[]
  attachments?: unknown[]
  files?: unknown[]
}

export function detectClaude(data: unknown): data is ClaudeConversation[] {
  if (!Array.isArray(data) || data.length === 0) return false
  const first = data[0] as ClaudeConversation | undefined
  return (
    !!first &&
    typeof first === "object" &&
    typeof first.uuid === "string" &&
    Array.isArray(first.chat_messages)
  )
}

export async function parseClaude(
  data: ClaudeConversation[],
  opts: ChatImportOptions
): Promise<ImportedConversation[]> {
  const out: ImportedConversation[] = []
  for (const conv of data) {
    if (!Array.isArray(conv.chat_messages) || conv.chat_messages.length === 0) continue
    const sessionId = stableImportId("s_clde_", conv.uuid)
    const createdAt = parseISO(conv.created_at) ?? Date.now()
    const updatedAt = parseISO(conv.updated_at) ?? createdAt
    const session: ChatSession = {
      id: sessionId,
      title: conv.name ?? opts.defaultTitle ?? "Imported from Claude",
      kind: "direct",
      createdAt,
      updatedAt,
      ...(opts.projectId ? { projectId: opts.projectId } : {}),
    }
    let omittedNonText = 0
    const messages: StoredMessage[] = []
    for (let i = 0; i < conv.chat_messages.length; i++) {
      const converted = toStoredMessage(
        conv.chat_messages[i]!,
        conv.uuid,
        sessionId,
        i,
        createdAt,
        opts.projectId
      )
      omittedNonText += converted.omittedNonText
      if (converted.message) messages.push(converted.message)
    }
    // Skip conversations whose messages all got filtered out — an empty
    // session adds noise to the UI without carrying any content.
    if (messages.length === 0) continue
    const warnings: ChatImportWarning[] = []
    if (omittedNonText > 0) {
      warnings.push({ code: "non-text-omitted", count: omittedNonText })
    }
    out.push({
      session,
      messages,
      ...(warnings.length > 0 ? { warnings } : {}),
    })
  }
  return out
}

function toStoredMessage(
  message: ClaudeMessage,
  convUuid: string,
  sessionId: string,
  index: number,
  baseCreatedAt: number,
  projectId?: string
): { message: StoredMessage | null; omittedNonText: number } {
  const { parts, omittedNonText } = extractParts(message)
  if (parts.length === 0) return { message: null, omittedNonText }
  const role: StoredMessage["role"] = message.sender === "human" ? "user" : "assistant"
  const createdAt = parseISO(message.created_at) ?? baseCreatedAt + index
  return {
    message: {
      id: stableImportId("m_clde_", `${convUuid}:${message.uuid || index}`),
      sessionId,
      ...(projectId ? { projectId } : {}),
      role,
      parts,
      metadata: { importSourceOwned: true },
      createdAt,
    },
    omittedNonText,
  }
}

function extractParts(message: ClaudeMessage): {
  parts: StoredMessage["parts"]
  omittedNonText: number
} {
  let omittedNonText = 0
  if (Array.isArray(message.attachments)) omittedNonText += message.attachments.length
  if (Array.isArray(message.files)) omittedNonText += message.files.length

  const parts: StoredMessage["parts"] = []
  if (Array.isArray(message.content) && message.content.length > 0) {
    const textChunks: string[] = []
    for (const block of message.content) {
      if (block.type === "text" && typeof block.text === "string" && block.text.length > 0) {
        textChunks.push(block.text)
      } else if (block.type === "thinking") {
        const thinkingText = block.thinking ?? block.text ?? ""
        if (thinkingText.length > 0) {
          parts.push({ type: "reasoning", text: thinkingText } as StoredMessage["parts"][number])
        }
      } else {
        omittedNonText += 1
      }
    }
    if (textChunks.length > 0) {
      parts.push({ type: "text", text: textChunks.join("\n") })
    }
  }

  if (
    !parts.some((p) => p.type === "text") &&
    typeof message.text === "string" &&
    message.text.length > 0
  ) {
    parts.push({ type: "text", text: message.text })
  }

  return { parts, omittedNonText }
}

function parseISO(value: string | undefined): number | null {
  if (!value) return null
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : null
}
