import { test } from "node:test"
import assert from "node:assert/strict"
import { sandboxMcpEntry } from "./sandbox.ts"

test("isolated stdio preserves explicit variables and drops ambient credentials", () => {
  const prior = process.env.COGNIA_TEST_MCP_SECRET
  try {
    process.env.COGNIA_TEST_MCP_SECRET = "ambient"
    for (const type of ["stdio", undefined]) {
      const entry = { ...(type ? { type } : {}), command: "test", env: { EXPLICIT: "yes" } }
      const scoped = sandboxMcpEntry(entry, { enabled: true, network: "off" })
      assert.equal(scoped?.env?.EXPLICIT, "yes")
      assert.equal(scoped?.env?.COGNIA_TEST_MCP_SECRET, undefined)
      assert.equal(scoped?.env?.PATH, process.env.PATH)
      assert.deepEqual(entry.env, { EXPLICIT: "yes" })
      assert.equal(sandboxMcpEntry(entry, undefined), entry)
    }
  } finally {
    if (prior === undefined) delete process.env.COGNIA_TEST_MCP_SECRET
    else process.env.COGNIA_TEST_MCP_SECRET = prior
  }
})
