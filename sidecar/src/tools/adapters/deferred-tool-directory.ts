// The list of deferred tools a conversation carries in its system message.
//
// Names alone are cheap for the built-in catalog and ruinous for a large one:
// 5,000 MCP tools cost 69,000 tokens on every request. The list therefore has
// its own size limit. Up to it every name is printed; past it the sources with
// the longest lists give a count instead, and ToolSearch finds the rest.
//
// The text depends only on the tools, so an unchanged catalog keeps the
// provider's prompt cache warm.

/** About 1,000 tokens: tool names run at three characters each. The built-in catalog needs a third. */
const MAX_LIST_CHARS = 3_000

export interface DeferredTool {
  name: string
  /** Where the tool comes from: a built-in category, the plugins, or `mcp__<server>__*`. */
  source: string
}

const SEPARATOR = "; "
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
const tools = (count: number) => `${count} ${count === 1 ? "tool" : "tools"}`

/** The deferred tools as one line, never longer than about `maxChars`. */
export function listDeferredTools(
  deferred: readonly DeferredTool[],
  maxChars: number = MAX_LIST_CHARS
): { text: string; complete: boolean } {
  const names = deferred.map((tool) => tool.name).join(", ")
  if (names.length <= maxChars) return { text: names, complete: true }

  const bySource = new Map<string, string[]>()
  for (const { name, source } of deferred) {
    const known = bySource.get(source)
    if (known) known.push(name)
    else bySource.set(source, [name])
  }
  const sources = [...bySource].map(([source, members]) => ({
    source,
    size: members.length,
    text: `${source}: ${members.join(", ")}`,
    count: `${source} (${tools(members.length)})`,
  }))
  let length = sources.reduce((sum, entry) => sum + entry.text.length + SEPARATOR.length, 0)
  for (const entry of [...sources].sort(
    (a, b) => b.text.length - a.text.length || compare(a.source, b.source)
  )) {
    if (length <= maxChars) break
    length -= entry.text.length - entry.count.length
    entry.text = entry.count
  }

  // Still too long: there are too many sources to name. Keep the largest.
  const kept: typeof sources = []
  let used = 0
  for (const entry of sources.sort((a, b) => b.size - a.size || compare(a.source, b.source))) {
    used += entry.text.length + SEPARATOR.length
    if (used > maxChars) break
    kept.push(entry)
  }
  const unnamed = sources.slice(kept.length)
  const lines = kept.sort((a, b) => compare(a.source, b.source)).map((entry) => entry.text)
  if (unnamed.length > 0) {
    const count = unnamed.reduce((sum, entry) => sum + entry.size, 0)
    lines.push(
      `${unnamed.length} more ${unnamed.length === 1 ? "source" : "sources"} (${tools(count)})`
    )
  }
  return { text: lines.join(SEPARATOR), complete: false }
}
