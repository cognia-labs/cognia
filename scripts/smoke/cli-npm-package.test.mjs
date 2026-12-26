import assert from "node:assert/strict"
import test from "node:test"

import { cleanEnvironment, scriptedReply, toolProblems } from "./cli-npm-package.mjs"

const tool = (content) => ({ role: "tool", content })

test("the scripted model asks for each tool once, then answers", () => {
  const asked = (messages) => scriptedReply(messages)[0].choices[0].delta
  assert.equal(asked([]).tool_calls[0].function.name, "read")
  assert.equal(asked([tool("x")]).tool_calls[0].function.name, "call_deferred_tool")
  assert.deepEqual(asked([tool("x"), tool("y")]), { role: "assistant", content: "done" })
})

test("a tool that failed or never ran is reported", () => {
  assert.deepEqual(toolProblems([tool("function greet"), tool("greet at 1")]), [])
  assert.deepEqual(toolProblems([tool("function greet")]), ["1 of 2 tools answered"])
  assert.deepEqual(toolProblems([tool("function greet"), tool("no launcher")]), [
    "call_deferred_tool answered: no launcher",
  ])
})

test("an override in the caller's environment does not reach the package", () => {
  assert.deepEqual(
    cleanEnvironment(
      { PATH: "/bin", COGNIA_SIDECAR_SCRIPT: "/repo/x", NODE_PATH: "/y" },
      { HOME: "/h" }
    ),
    { PATH: "/bin", HOME: "/h" }
  )
})
