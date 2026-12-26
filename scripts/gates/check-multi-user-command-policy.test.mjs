import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { auditMultiUserDesktopCommandPolicy } from "./check-multi-user-command-policy.mjs"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, "../..")

const commandsDoc = JSON.parse(
  fs.readFileSync(path.join(REPO_ROOT, "protocol/companion-commands.json"), "utf8")
)
const policyDoc = JSON.parse(
  fs.readFileSync(path.join(REPO_ROOT, "protocol/multi-user-desktop-command-policy.json"), "utf8")
)

test("repository desktop command policy covers every command of its groups cleanly", () => {
  const result = auditMultiUserDesktopCommandPolicy({ commandsDoc, policyDoc })
  assert.equal(result.ok, true, result.errors.join("\n"))
  const prefixes = Object.keys(policyDoc.groups)
  const governed = commandsDoc.commands.filter((command) =>
    prefixes.some((prefix) => command.name.startsWith(prefix))
  )
  assert.ok(governed.length > 0)
  assert.equal(result.checkedCount, governed.length)
})

test("rejects an unclassified desktop command added to companion-commands.json", () => {
  const mutated = {
    ...commandsDoc,
    commands: [
      ...commandsDoc.commands,
      { name: "managed_desktop_new_unclassified", target: "execution", capability: "host.admin" },
    ],
  }
  const result = auditMultiUserDesktopCommandPolicy({ commandsDoc: mutated, policyDoc })
  assert.equal(result.ok, false)
  assert.ok(result.errors.some((e) => e.includes("managed_desktop_new_unclassified")))
})

test("rejects cua_sandbox command promoted out of client.local", () => {
  const mutated = {
    ...commandsDoc,
    commands: commandsDoc.commands.map((c) =>
      c.name === "cua_sandbox_create"
        ? { ...c, target: "execution", capability: "host.execute" }
        : c
    ),
  }
  const result = auditMultiUserDesktopCommandPolicy({ commandsDoc: mutated, policyDoc })
  assert.equal(result.ok, false)
  assert.ok(result.errors.some((e) => e.includes("cua_sandbox_create")))
})

test("rejects environment_task_shell command exposed outside service.internal", () => {
  const mutated = {
    ...commandsDoc,
    commands: commandsDoc.commands.map((c) =>
      c.name === "environment_task_shell_exec"
        ? { ...c, target: "execution", capability: "host.execute" }
        : c
    ),
  }
  const result = auditMultiUserDesktopCommandPolicy({ commandsDoc: mutated, policyDoc })
  assert.equal(result.ok, false)
  assert.ok(result.errors.some((e) => e.includes("environment_task_shell_exec")))
})
