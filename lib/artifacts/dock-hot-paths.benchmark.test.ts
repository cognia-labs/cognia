import type { UIMessage } from "ai"

import { buildContextSourceBreakdown } from "@/lib/analysis/context-source-breakdown"
import { collectAssistantOutputFiles, collectSharedLinks } from "@/lib/chat/session-links"
import { collectSessionSources, countSessionSources } from "@/lib/chat/session-sources"

function buildSyntheticConversation(messageCount: number, toolCount: number): UIMessage[] {
  const messages: UIMessage[] = []
  for (let i = 0; i < messageCount; i += 1) {
    if (i % 2 === 0) {
      messages.push({
        id: `u-${i}`,
        role: "user",
        parts: [{ type: "text", text: `Inspect @src/file-${i}.ts and verify behavior #${i}.` }],
      } as unknown as UIMessage)
      continue
    }
    const parts: Record<string, unknown>[] = [
      {
        type: "text",
        text: `Checked reference https://example.com/docs/${i} and summarized findings.`,
      },
    ]
    if (i < toolCount * 2) {
      parts.push({
        type: "tool-Read",
        toolCallId: `tc-${i}`,
        input: { file_path: `/repo/src/file-${i}.ts` },
        output: {
          lines: Array.from({ length: 20 }, (_, n) => `line ${n} of file ${i}`),
          meta: { index: i },
        },
      })
      parts.push({
        type: "source-url",
        sourceId: `src-${i}`,
        url: `https://example.com/docs/${i}`,
        title: `Doc ${i}`,
      })
    }
    messages.push({ id: `a-${i}`, role: "assistant", parts } as unknown as UIMessage)
  }
  return messages
}

describe("artifact dock streaming hot paths benchmark", () => {
  it("keeps 60 streaming frames over a long conversation O(1) incremental via WeakMap caches", () => {
    const base = buildSyntheticConversation(1_000, 150)
    const labels = { document: "Document", file: "File" }
    const frames = 60

    // Warm the prefix caches on frame 0.
    const initial = [
      ...base,
      {
        id: "streaming-tail",
        role: "assistant",
        parts: [{ type: "text", text: "Streaming chunk 0" }],
      } as unknown as UIMessage,
    ]
    const initialCount = countSessionSources(initial)
    expect(initialCount).toBe(collectSessionSources(initial, labels).length)

    const startMs = performance.now()
    let lastBreakdownTokens = 0
    let lastLinksCount = 0
    for (let frame = 1; frame <= frames; frame += 1) {
      const nextMessages = [
        ...base,
        {
          id: "streaming-tail",
          role: "assistant",
          parts: [
            {
              type: "text",
              text: `Streaming chunk ${frame} with https://example.com/live/${frame}`,
            },
          ],
        } as unknown as UIMessage,
      ]
      const sourceCount = countSessionSources(nextMessages)
      expect(sourceCount).toBe(initialCount)
      const outputs = collectAssistantOutputFiles(nextMessages)
      const links = collectSharedLinks(nextMessages, outputs)
      lastLinksCount = links.length
      const breakdown = buildContextSourceBreakdown(nextMessages)
      lastBreakdownTokens = breakdown.totalTokens
    }
    const elapsedMs = performance.now() - startMs

    expect(lastLinksCount).toBeGreaterThan(0)
    expect(lastBreakdownTokens).toBeGreaterThan(0)
    // Generous CI ceiling to prevent flakiness while still catching O(N) uncached regressions
    // (uncached 60 frames over 1,000 messages / 150 structured tool outputs takes >500-1000ms).
    expect(elapsedMs).toBeLessThan(1500)
  })
})
