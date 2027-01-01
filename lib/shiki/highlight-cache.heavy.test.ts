/**
 * @jest-environment node
 */
// Shiki is ESM-only, so the real one runs in a second Node process.
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"

const PROBE = `
import { codeToTokens } from "shiki"
import { registerGrammar } from "@/lib/plugin/bridge/grammars-bridge"
import { codeHighlight, splitCodeChunks } from "@/lib/shiki/highlight-cache"

const lines = (highlight, code) =>
  splitCodeChunks(code).chunks.flatMap((_, index) => highlight.chunk(index) ?? [])
const finished = (code, language, theme) => {
  const highlight = codeHighlight(code, language, theme)
  const last = splitCodeChunks(code).chunks.length - 1
  return new Promise((resolve) => highlight.watch(last, () => resolve(lines(highlight, code))))
}
/** Every visible character with its colours. */
const ink = (tokens, text, style) =>
  tokens.map((line) => line.flatMap((token) => Array.from(text(token), (character) =>
    character.trim() ? [character, style(token)["--shiki-light"], style(token)["--shiki-dark"]] : [character])))

async function main() {
  // A comment and a template string that are open where the chunks are cut.
  const body = Array.from({ length: 60 }, (_, at) => "  line " + at + " of \${at} // text")
  const code = ["/*", ...body, "*/", "const text = \`", ...body, "\`", "", "export const x = 1"].join("\\n")
  const theme = { light: "min-light", dark: "nord" }
  const chunked = await finished(code, "ts", theme)
  const whole = await codeToTokens(code, { lang: "ts", themes: theme, defaultColor: false })

  const grammar = { scopeName: "source.probe", patterns: [{ match: "key", name: "keyword.control" }] }
  registerGrammar({
    pluginId: "probe", scopeName: "source.probe", language: "probe",
    grammarPath: "probe.json", payload: JSON.stringify(grammar),
  })
  const plugin = await finished("key value", "probe")
  const long = await finished("const x = '" + "y".repeat(5000) + "'\\nconst z = 1", "ts")
  console.log(JSON.stringify({
    text: chunked.map((line) => line.map(({ text }) => text).join("")).join("\\n") === code,
    sameInk:
      JSON.stringify(ink(chunked, (token) => token.text, (token) => token.style)) ===
      JSON.stringify(ink(whole.tokens, (token) => token.content, (token) => token.htmlStyle)),
    colours: new Set(chunked.flat().map(({ style }) => style["--shiki-dark"])).size,
    plugin: plugin[0].map(({ text }) => text),
    long: long.map((line) => line.length),
  }))
}
void main()
`

it("colours code in chunks as Shiki colours it whole, in both themes", () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "cognia-highlight-"))
  const bundle = path.join(directory, "probe.cjs")
  let output = ""
  try {
    execFileSync(
      require.resolve("esbuild/bin/esbuild"),
      [
        "--bundle",
        "--platform=node",
        "--format=cjs",
        // `jsonc-parser`'s UMD build, its `main`, cannot be bundled.
        "--main-fields=module,main",
        "--log-level=error",
        "--loader=tsx",
        "--outfile=" + bundle,
      ],
      { encoding: "utf8", input: PROBE, cwd: process.cwd() }
    )
    output = execFileSync(process.execPath, [bundle], { encoding: "utf8", timeout: 20_000 })
  } finally {
    rmSync(directory, { force: true, recursive: true })
  }
  expect(JSON.parse(output)).toMatchObject({
    text: true,
    sameInk: true,
    // A grammar from a plugin works although Shiki does not ship the language.
    plugin: ["key", " value"],
    // Too long a line is one token; the next one is coloured again.
    long: [1, expect.any(Number)],
  })
  const { colours, long } = JSON.parse(output)
  expect(colours).toBeGreaterThan(3)
  expect(long[1]).toBeGreaterThan(1)
})
