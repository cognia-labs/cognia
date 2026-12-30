// The browser bridge resolves built-ins to /_cognia/builtin-plugins/<id>/resources.
// Keep public URLs on generic static hosts. Capacitor ships only canonical files.
import { existsSync, linkSync, lstatSync, readdirSync, readFileSync, renameSync, unlinkSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { randomUUID } from "node:crypto"
import profile from "../../lib/plugin/distribution/product-profile.json" with { type: "json" }

export function compactPluginMirrors(directory, { mobile = false } = {}) {
  let files = 0
  let bytes = 0
  const builtinRoot = path.join(directory, "_cognia/builtin-plugins")
  const receiptPath = path.join(directory, "../.cache/plugin-artifact-access/receipt.json")
  const receipt =
    mobile && existsSync(receiptPath) ? JSON.parse(readFileSync(receiptPath, "utf8")) : null
  const aliases = receipt?.mobile ? receipt.mobileResources?.files : undefined
  function compare(mirror, resources) {
    if (!lstatSync(resources, { throwIfNoEntry: false })?.isDirectory()) return
    for (const entry of readdirSync(mirror, { withFileTypes: true })) {
      const alias = path.join(mirror, entry.name)
      let canonical = path.join(resources, entry.name)
      if (entry.isDirectory()) {
        compare(alias, canonical)
        continue
      }
      if (!entry.isFile()) continue
      if (aliases && entry.name.endsWith(".clone.svg")) {
        const key = path.relative(builtinRoot, canonical).replaceAll(path.sep, "/")
        const sibling = aliases[key]
        if (sibling && path.posix.dirname(sibling) === path.posix.dirname(key)) {
          canonical = path.join(resources, path.basename(sibling))
        }
      }
      const original = lstatSync(canonical, { throwIfNoEntry: false })
      if (!original?.isFile()) continue
      const duplicate = lstatSync(alias)
      if (!mobile && original.dev === duplicate.dev && original.ino === duplicate.ino) continue
      if (original.size !== duplicate.size || !readFileSync(alias).equals(readFileSync(canonical))) continue
      if (mobile) unlinkSync(alias)
      else {
        const temporary = alias + "." + randomUUID()
        try {
          linkSync(canonical, temporary)
        } catch (error) {
          if (["ENOTSUP", "EPERM", "EXDEV"].includes(error.code)) continue
          throw error
        }
        renameSync(temporary, alias)
      }
      files++
      bytes += original.size
    }
  }
  if (existsSync(path.join(directory, "plugins"))) {
    for (const { id } of profile.browser) {
      const mirror = path.join(directory, "plugins", id)
      if (lstatSync(mirror, { throwIfNoEntry: false })?.isDirectory()) {
        compare(mirror, path.join(builtinRoot, id, "resources"))
      }
    }
  }
  return { files, bytes }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url) &&
    process.env.NEXT_PUBLIC_PLATFORM !== "mobile") {
  const { files, bytes } = compactPluginMirrors(process.argv[2])
  console.log(`[plugins] Shared ${bytes} bytes across ${files} legacy URLs`)
}
