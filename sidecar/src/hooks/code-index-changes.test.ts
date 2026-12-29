import { test } from "node:test"
import assert from "node:assert/strict"

import { buildCodeIndexHooks } from "./code-index-changes.ts"

test("every edit is reported by its path, and nothing else is", async () => {
  const reported: string[] = []
  const [entry] = buildCodeIndexHooks("/repo", (paths) => void reported.push(...paths)).PostToolUse
  const [hook] = entry!.hooks
  for (const input of [
    { tool_name: "Edit", tool_input: { file_path: "/repo/a.ts" } },
    { tool_name: "NotebookEdit", tool_input: { notebook_path: "/repo/b.ipynb" } },
    { tool_name: "Write", tool_input: { file_path: "src/d.ts" } },
    { tool_name: "Read", tool_input: { file_path: "/repo/c.ts" } },
    { tool_name: "Write", tool_input: null },
    {},
  ])
    assert.deepEqual(await hook!(input as Parameters<NonNullable<typeof hook>>[0]), {})
  assert.deepEqual(reported, ["/repo/a.ts", "/repo/b.ipynb", "/repo/src/d.ts"])
})
