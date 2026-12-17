// Next adds routes to the running Rspack compilation. Even without a source
// edit, that changes the list of chunks emitted inline for each import().
// Give only that generated list its own HMR boundary. Look up the function
// at call time so an already mounted component uses the latest chunk list.
import { fileURLToPath } from "node:url"
import names from "../../packages/plugin-contract/src/lib/icons/lucide-icon-names.generated.json" with { type: "json" }
import { initSync, parse } from "es-module-lexer"
import sources from "next/dist/compiled/webpack-sources3/index.js"

const { RawSource, ReplaceSource, SourceMapSource } = sources
const filename = fileURLToPath(import.meta.url)
initSync()

export default function devImportLoader(source, map) {
  // A chunk request between check(false) and apply() puts Rspack back
  // into prepare. Wait for that chunk, leaving real failures to Next.
  if (this.resourcePath.endsWith("hot-reloader-app.js")) {
    const at = source.indexOf("return module.hot.apply();")
    if (at < 0) return this.callback(null, source, map)
    const hot = new ReplaceSource(
      map ? new SourceMapSource(source, this.resourcePath, map) : new RawSource(source)
    )
    hot.insert(at, `if (module.hot.status() === "prepare") {
      return new Promise((resolve, reject) => {
        const resume = (status) => {
          if (status === "prepare") return
          module.hot.removeStatusHandler(resume)
          if (status === "ready") resolve(module.hot.apply())
          else reject(new Error("Unexpected hot update status " + status))
        }
        module.hot.addStatusHandler(resume)
      })
    }
    `)
    const result = hot.sourceAndMap()
    return this.callback(null, result.source, result.map)
  }

  // Next 16.4.5 broadcasts SYNC to *all* tabs when one connects, but
  // web-socket.js remembers only the first SYNC hash, not subsequent BUILT
  // hashes. A second tab after a lazy build then looks like a server restart.
  // Rspack Stats.toJson also returns "XXXX" for superseded stats while
  // compiling. Forward that SYNC's metadata without a fictitious hash.
  // Keep Next's restart check intact for real hashes.
  if (
    this.resourcePath.endsWith("web-socket.js") &&
    source.includes("let mostRecentCompilationHash = null;")
  ) {
    const sync =
      "if (message.type === _hotreloadertypes.HMR_MESSAGE_SENT_TO_BROWSER.SYNC && 'hash' in message)"
    const at = source.indexOf(sync)
    if (at < 0) {
      return this.callback(null, source, map)
    }
    const socket = new ReplaceSource(
      map ? new SourceMapSource(source, this.resourcePath, map) : new RawSource(source)
    )
    socket.insert(
      at,
      `if (message.type === _hotreloadertypes.HMR_MESSAGE_SENT_TO_BROWSER.SYNC && message.hash === "XXXX") delete message.hash;
if (message.type === _hotreloadertypes.HMR_MESSAGE_SENT_TO_BROWSER.BUILT && message.hash && !message.errors?.length) mostRecentCompilationHash = message.hash;
`
    )
    const result = socket.sourceAndMap()
    return this.callback(null, result.source, result.map)
  }
  const icons = source.includes("!=!lucide-react") && this.getOptions().catalog
  if (!icons && !source.includes("import(")) return this.callback(null, source, map)

  let edited
  for (const { n: request, ss, se, s, e, d, a } of parse(source)[0]) {
    // Next has already enumerated these named imports. Leave other Lucide
    // exports, namespace imports and future unknown names to Next as usual.
    if (icons && d === -1 && request) {
      const barrel = /^__barrel_optimize__\?names=([^!]+)!=!lucide-react$/.exec(request)
      if (barrel?.[1].split(",").every((name) => Object.hasOwn(names.exportNames, name))) {
        edited ??= new ReplaceSource(
          map ? new SourceMapSource(source, this.resourcePath, map) : new RawSource(source)
        )
        edited.replace(s, e - 1, "@/scripts/build/dev-lucide-icons.cjs")
      }
      continue
    }
    // Keep context imports, import attributes and magic comments (including
    // webpackIgnore) under the compiler's own handling.
    if (
      !request ||
      d < 0 ||
      a >= 0 ||
      source.slice(d + 1, s).trim() ||
      source.slice(e, se - 1).trim()
    )
      continue
    edited ??= new ReplaceSource(
      map ? new SourceMapSource(source, this.resourcePath, map) : new RawSource(source)
    )
    const query = encodeURIComponent(request).replaceAll("!", "%21")
    // A root alias resolves identically from every importer. Give it one
    // HMR boundary across the whole graph, keeping relative paths local.
    const origin = request.startsWith("@/") ? filename : this.resourcePath
    const loader = `!!${filename}?${query}!${origin}`
    edited.replace(ss, se - 1, `require(${JSON.stringify(loader)}).default()`)
  }
  if (!edited) return this.callback(null, source, map)
  const result = edited.sourceAndMap()
  this.callback(null, result.source, result.map)
}

// Relative and package requests still use the issuer for resolution. Return
// the helper before the loader runner reads or transforms its resource.
export function pitch() {
  if (typeof this.query !== "string" || !this.query) return
  const request = JSON.stringify(decodeURIComponent(this.query.slice(1)))
  return `export default function load() { return import(${request}) }
if (import.meta.webpackHot) import.meta.webpackHot.accept()`
}
