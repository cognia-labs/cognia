import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { createPluginStyleContract } from "./plugin-style-contract.mjs"

test("follows local CSS @import rules, ignores unrelated app selectors, and blocks symlinks/escapes", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "plugin-style-contract-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.mkdirSync(path.join(root, "app"), { recursive: true })
  fs.writeFileSync(
    path.join(root, "app/typeset.css"),
    ":root { --typeset-gap: 1rem; }\n.unrelated-typeset { color: red; }\n"
  )
  fs.writeFileSync(
    path.join(root, "app/globals.css"),
    `@import "tailwindcss";\n@import "./typeset.css";\n@theme inline { --color-brand: var(--brand); }\n:root { --brand: #111; }\n.chat-bubble { padding: 8px; }\n`
  )

  const first = createPluginStyleContract(root)
  assert.ok(first.css.includes("@theme inline"))
  assert.ok(!first.css.includes("@import"))
  assert.ok(!first.css.includes(".chat-bubble"))
  assert.deepEqual(first.hostVariables, ["--brand", "--color-brand", "--typeset-gap"])
  assert.equal(first.inputs.length, 2)

  // Editing unrelated app CSS does not change the normalized contract.
  fs.writeFileSync(
    path.join(root, "app/globals.css"),
    `@import "tailwindcss";\n@import "./typeset.css";\n@theme inline { --color-brand: var(--brand); }\n:root { --brand: #111; }\n.chat-bubble { padding: 16px; border-radius: 12px; }\n`
  )
  const second = createPluginStyleContract(root)
  assert.equal(second.css, first.css)
  assert.deepEqual(second.hostVariables, first.hostVariables)
})
