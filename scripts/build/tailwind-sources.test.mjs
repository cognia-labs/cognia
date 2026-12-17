import assert from "node:assert/strict"
import fs from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import { test } from "node:test"
import tailwind from "@tailwindcss/postcss"

const postcss = createRequire(import.meta.resolve("@tailwindcss/postcss"))("postcss")

test("Tailwind scans host UI and Markdown without following workspace dependencies or output", async (t) => {
  const repo = path.resolve(import.meta.dirname, "../..")
  const cache = path.join(repo, ".cache")
  fs.mkdirSync(cache, { recursive: true })
  const root = fs.mkdtempSync(path.join(cache, "tailwind-sources-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))

  // Simulate an exported source tree without .gitignore, including a linked package.
  const write = (file, value) => {
    const output = path.join(root, file)
    fs.mkdirSync(path.dirname(output), { recursive: true })
    fs.writeFileSync(output, value)
  }
  write("app/page.tsx", "z-101")
  write("components/button.tsx", "z-102")
  write("lib/presentation.ts", "z-103")
  write("workspace/src/button.tsx", "z-104")
  write("workspace/node_modules/vendor/index.js", "z-201")
  fs.mkdirSync(path.join(root, "packages"))
  fs.symlinkSync(path.join(root, "workspace"), path.join(root, "packages/plugin-ui"), "junction")
  write("node_modules/streamdown/dist/index.js", "z-105")
  write(".next/dev/static/chunks/page.js", "z-202")
  write("crates/fixture/src/lib.rs", "z-203")
  write("components/button.test.tsx", "z-204")
  write("public/bundle.js", "z-205")
  write("plugins/sample/index.ts", "z-206")
  const css = fs.readFileSync(path.join(repo, "app/globals.css"), "utf8")
  const inputs = css.match(/^@(?:import "tailwindcss"|source ).+/gm)
  const result = await postcss([tailwind({ base: root, optimize: false })]).process(
    inputs.join("\n"),
    { from: path.join(root, "app/globals.css") }
  )
  for (const z of [101, 102, 103, 104, 105]) assert.ok(result.css.includes(`.z-${z} `), `z-${z}`)
  for (const z of [201, 202, 203, 204, 205, 206]) assert.ok(!result.css.includes(`.z-${z} `), `z-${z}`)
})
