import { glob } from "node:fs/promises"
import { join, relative, sep } from "node:path"
import { pathToFileURL } from "node:url"
import { loader } from "fumadocs-core/source"
import type { Plugin } from "fumadocs-mdx"
import { register } from "fumadocs-mdx/node"
import { server } from "fumadocs-mdx/runtime/server"
import type { InternalTypeConfig } from "fumadocs-mdx/runtime/types"
import { docsSourceOptions, i18n } from "./i18n"

async function collectionEntries(
  collection: { dir: string; patterns: string[] },
  kind: "meta" | "page"
) {
  const metadata = kind === "meta"
  const files = await Array.fromAsync(glob(collection.patterns, { cwd: collection.dir }))
  const entries: Record<string, () => Promise<unknown>> = {}
  // Fumadocs sorts its generated imports before building the collection.
  for (const file of files.sort()) {
    const url = pathToFileURL(join(collection.dir, file))
    url.search = metadata ? "collection=docs" : "collection=docs&only=frontmatter"
    entries[file.replaceAll(sep, "/")] = async () => {
      const entry = await import(url.href)
      return metadata ? entry.default : entry
    }
  }
  return entries
}

export const docsNavigation: Plugin = {
  name: "docs-navigation",
  async emit() {
    const collection = this.core.getCollection("docs")
    if (collection?.type !== "docs")
      throw new Error("The docs collection is required for navigation")

    // Use the same Fumadocs loaders as the site, without evaluating any MDX bodies.
    register({
      configPath: this.core.configPath,
      outDir: join(this.core.outDir, "navigation-loader"),
      macro: false,
    })
    const [metadata, frontmatter] = await Promise.all([
      collectionEntries(collection.meta, "meta"),
      collectionEntries(collection.docs, "page"),
    ])
    const docs = await server<typeof import("../source.config"), InternalTypeConfig>().docs(
      "docs",
      relative(process.cwd(), collection.dir).replaceAll(sep, "/"),
      metadata,
      frontmatter
    )
    const source = loader({ ...docsSourceOptions, source: docs.toFumadocsSource() })
    const navigation = Object.fromEntries(
      i18n.languages.map((lang) => [lang, source.getPageTree(lang)])
    )
    return [{ path: "docs-navigation.json", content: JSON.stringify(navigation) }]
  },
}
