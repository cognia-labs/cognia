// The post-loader redirects only named icon imports here. Use Lucide's own
// factory (including its context, ref and accessibility handling) with the
// geometry already available to the app's by-name icon picker.
/* eslint-disable @typescript-eslint/no-require-imports -- CommonJS exposes lazy named properties without instantiating the full icon set. */
const { default: createLucideIcon } = require("lucide-react/dist/esm/createLucideIcon.mjs")
const { readLucideEntry } = require("@/lib/icons/lucide-catalog")
const { hasLucideIcon, lucideExportCatalogName } = require("@cognia/plugin-contract/lib/icons/lucide-icon-names")
/* eslint-enable @typescript-eslint/no-require-imports */
const cache = new Map()

module.exports = new Proxy(Object.create(null), {
  get(_, key) {
    if (typeof key !== "string") return undefined
    // Two distinct icons can have identical geometry (Clock and Clock4).
    // Prefer the package's canonical name before looking up renamed aliases.
    const bare = key.replace(/^Lucide|Icon$/, "")
    const id = hasLucideIcon(key) ? key : hasLucideIcon(bare) ? bare : lucideExportCatalogName(key)
    if (!id) return undefined
    if (!cache.has(id)) {
      const { className, iconNode } = readLucideEntry(id)
      const [name, ...aliases] = className.split(" ").map((value) => value.slice("lucide-".length))
      const data = { name, size: 24, node: iconNode }
      if (aliases.length) data.aliases = aliases
      cache.set(id, createLucideIcon(data))
    }
    return cache.get(id)
  },
})
