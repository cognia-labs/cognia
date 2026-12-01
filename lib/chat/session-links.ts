/**
 * What a conversation *produced* that lives behind a URL: files the assistant
 * attached and links it shared in its replies.
 *
 * Pure so the dock's results section, the summary card and the dock's New Tab
 * page can read the same lists without walking the transcript three ways.
 */

import type { UIMessage } from "ai"

import { findUrlSpans } from "@/lib/chat/link-token"

export interface SessionOutputFile {
  url: string
  filename?: string
  mediaType?: string
}

const OUTPUT_PROTOCOLS = new Set(["https:", "http:", "blob:", "data:"])

interface CachedMessageOutputs {
  role: UIMessage["role"]
  parts: UIMessage["parts"]
  files: SessionOutputFile[]
}

interface CachedMessageLinks {
  role: UIMessage["role"]
  parts: UIMessage["parts"]
  urls: string[]
}

const messageOutputsCache = new WeakMap<UIMessage, CachedMessageOutputs>()
const messageLinksCache = new WeakMap<UIMessage, CachedMessageLinks>()

function extractMessageOutputFiles(message: UIMessage): SessionOutputFile[] {
  const cached = messageOutputsCache.get(message)
  if (cached && cached.parts === message.parts && cached.role === message.role) {
    return cached.files
  }
  const files: SessionOutputFile[] = []
  if (message.role === "assistant") {
    for (const part of message.parts) {
      if (part.type !== "file") continue
      try {
        const url = new URL(part.url)
        if (!OUTPUT_PROTOCOLS.has(url.protocol)) continue
        files.push({ url: url.href, filename: part.filename, mediaType: part.mediaType })
      } catch {
        /* Incomplete streaming file parts are not actionable yet. */
      }
    }
  }
  messageOutputsCache.set(message, { role: message.role, parts: message.parts, files })
  return files
}

function extractMessageLinks(message: UIMessage): string[] {
  const cached = messageLinksCache.get(message)
  if (cached && cached.parts === message.parts && cached.role === message.role) {
    return cached.urls
  }
  const urls: string[] = []
  if (message.role === "assistant") {
    for (const part of message.parts) {
      if (part.type !== "text") continue
      for (const span of findUrlSpans(part.text)) {
        try {
          urls.push(new URL(span.raw).href)
        } catch {
          /* Incomplete streaming links cannot be opened yet. */
        }
      }
    }
  }
  messageLinksCache.set(message, { role: message.role, parts: message.parts, urls })
  return urls
}

/**
 * Files the assistant attached to its own messages, deduplicated by URL.
 *
 * Citations, user attachments and tool payload URLs are inputs, not evidence
 * that something was produced, so only assistant `file` parts count.
 */
export function collectAssistantOutputFiles(messages: readonly UIMessage[]): SessionOutputFile[] {
  const files = new Map<string, SessionOutputFile>()
  for (const message of messages) {
    if (message.role !== "assistant") continue
    for (const file of extractMessageOutputFiles(message)) {
      files.set(file.url, file)
    }
  }
  return [...files.values()]
}

/**
 * Links the assistant wrote into its replies, first occurrence first, minus
 * any URL already listed as an output file.
 *
 * Per-message URL scanning is cached in a `WeakMap<UIMessage, ...>` so 60fps
 * streaming only parses the trailing in-flight message.
 */
export function collectSharedLinks(
  messages: readonly UIMessage[],
  outputs: readonly SessionOutputFile[] = []
): string[] {
  const links = new Set<string>()
  const outputUrls = outputs.length > 0 ? new Set(outputs.map((output) => output.url)) : null
  for (const message of messages) {
    if (message.role !== "assistant") continue
    for (const href of extractMessageLinks(message)) {
      if (!outputUrls || !outputUrls.has(href)) links.add(href)
    }
  }
  return [...links]
}
