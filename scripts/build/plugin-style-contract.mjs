/** Extract the portable Host CSS style contract (@theme, @custom-variant, host custom properties). */
import fs from "node:fs"
import path from "node:path"
import { createRequire } from "node:module"

const require = createRequire(import.meta.url)
const cssRequire = createRequire(require.resolve("@tailwindcss/postcss"))
const postcss = cssRequire("postcss")

function localImportTarget(params) {
  const match = /^(?:url\(\s*)?["'](\.[^"']+)["']\s*\)?/.exec(params.trim())
  return match?.[1] ?? null
}

export function createPluginStyleContract(root) {
  const realRoot = fs.realpathSync(root)
  const entry = path.join(root, "app/globals.css")
  const definitions = []
  const hostVariables = new Set()
  const inputs = []
  const visited = new Set()

  const visit = (file) => {
    const resolved = path.resolve(file)
    if (fs.lstatSync(resolved).isSymbolicLink())
      throw new Error(`Symlink in plugin style contract source: ${path.relative(root, resolved)}`)
    const real = fs.realpathSync(resolved)
    if (!real.startsWith(`${realRoot}${path.sep}`))
      throw new Error(`Plugin style contract import escapes root: ${path.relative(root, resolved)}`)
    if (visited.has(real)) return
    visited.add(real)
    inputs.push(resolved)
    const sheet = postcss.parse(fs.readFileSync(real, "utf8"))
    for (const node of sheet.nodes) {
      if (node.type === "atrule" && node.name === "import") {
        const relative = localImportTarget(node.params)
        if (relative) {
          const target = path.resolve(path.dirname(real), relative)
          if (fs.existsSync(target)) visit(target)
        }
      } else if (node.type === "atrule" && ["theme", "custom-variant"].includes(node.name)) {
        definitions.push(`${node.toString()}${node.nodes ? "" : ";"}`)
      }
    }
    sheet.walkDecls((declaration) => {
      if (declaration.prop.startsWith("--")) hostVariables.add(declaration.prop)
    })
  }

  visit(entry)
  return {
    schema: 1,
    css: definitions.join("\n"),
    hostVariables: [...hostVariables].sort(),
    inputs,
  }
}
