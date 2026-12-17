import { readFileSync } from "node:fs"

const generated = new URL("../../lib/modules/generated/dev-lazy.json", import.meta.url)

// Match complete resource paths and directory entry points. Settings panels
// such as "foo" must not accidentally defer "foo-runtime" or its boot hooks.
export function registryOptionalImports(file = generated) {
  const paths = JSON.parse(readFileSync(file, "utf8"))
  return paths.map((path) => new RegExp(RegExp.escape(path) + String.raw`(?:/index)?\.[jt]sx?$`))
}
