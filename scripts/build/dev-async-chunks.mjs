import { createHash } from "node:crypto"

// Next can insert a versioned link ahead of the last Rspack replacement.
// Rspack then retires only Next's link. Drop our older copy on successful
// activation so it cannot override new rules or retain a sheet per edit.
function activateWebviewSheet(tag) {
  if (!tag.sheet) return
  tag.sheet.disabled = false
  const url = tag.href.split("?")[0]
  const links = document.getElementsByTagName("link")
  for (let i = links.length - 1; i >= 0; i--) {
    const link = links[i]
    if (link !== tag && link.dataset.cogniaHmr === url) link.parentNode.removeChild(link)
  }
  tag.dataset.cogniaHmr = url
}

// Rspack skips dispose/apply if any download fails. The CSS handler keeps
// both arrays across updates, so leaving a failed batch staged also lets
// the next dispose remove sheets that are still in use.
function watchWebviewUpdate(promises, oldTags, newTags) {
  if (!newTags.length) return
  Promise.all(promises).catch(() => {
    // The original promise still reports the failure to Rspack. Complete
    // pending siblings through its error handler to release their callbacks.
    oldTags.length = 0
    for (const tag of newTags.splice(0)) {
      if (tag.onerror) tag.onerror({ type: "abort", target: tag })
      else if (tag.parentNode) tag.parentNode.removeChild(tag)
    }
  })
}

// Rspack 2.0 stages a loaded HMR link by switching rel to preload and back.
// WKWebView can reload the sheet after the old link is gone, even when
// staging with media. Toggle the loaded sheet without mutating the link.
export const devWebviewCss = {
  apply(compiler) {
    const plugin = "CogniaDevWebviewCss"
    compiler.hooks.thisCompilation.tap(plugin, (compilation) => {
      compilation.hooks.runtimeModule.tap(plugin, (module) => {
        if (module.name !== "css loading") return
        const source = module.source.source.toString("utf8")
        const stage = /tag\.as = "style";\s*tag\.rel = "preload";/
        const activate = 'newTags[i].rel = "stylesheet";'
        const register = "applyHandlers.push(applyHandler);"
        // Only change a recognized pair, never one half of the HMR protocol.
        if (!stage.test(source) || !source.includes(activate) || !source.includes(register)) return
        module.source.source = Buffer.from(
          source
            // Wait for all chunk loaders to append to the shared promise list.
            .replace(
              register,
              `${register}\nqueueMicrotask(() => (${watchWebviewUpdate})(promises, oldTags, newTags));`
            )
            .replace(stage, "if (tag.sheet) tag.sheet.disabled = true;")
            .replace(activate, `(${activateWebviewSheet})(newTags[i]);`)
        )
      })
    })
  },
}

// Next looks up browser errors in the last finished build. The Rspack bundled
// with next-rspack 16.4.5 points that object at the running build, and reading
// its modules then aborts the dev server (vercel/next.js#98213). Next catches
// this error and leaves the stack frame unmapped. Remove this once
// @next/rspack-core includes web-infra-dev/rspack#15454.
export const devRetiredBuild = {
  apply(compiler) {
    const plugin = "CogniaDevRetiredBuild"
    let last
    compiler.hooks.watchRun.tap(plugin, () => {
      if (!last) return
      Object.defineProperty(last, "modules", {
        get() {
          throw new Error("A newer build has started")
        },
      })
      last = undefined
    })
    compiler.hooks.thisCompilation.tap(plugin, (compilation) => {
      last = compilation
    })
  },
}

// Webpack normally inlines the list of chunks in every import() call. Next
// adds routes to the same compilation on demand. That changes which modules
// are already available to a lazy chunk and rewrites live importers, forcing
// a full reload mid-navigation. Keep the lists in the updatable runtime.
export const devAsyncChunks = {
  apply(compiler) {
    const { RuntimeGlobals, RuntimeModule } = compiler.webpack
    const plugin = "CogniaDevAsyncChunks"
    compiler.hooks.thisCompilation.tap(plugin, (compilation) => {
      const { runtimeTemplate, hooks } = compilation
      const keys = new WeakMap()
      const groups = new Map()
      hooks.afterOptimizeChunkIds.tap(plugin, () => {
        // A previously synchronous target can need a chunk once a second
        // route imports the caller. Record an empty list for that case.
        for (const owner of compilation.modules) {
          for (const block of owner.blocks) {
            const dep = block.dependencies[0]
            if (dep?.type !== "import()") continue
            const group = compilation.chunkGraph.getBlockChunkGroup(block)
            if (group?.getEntrypointChunk || group?.options.fetchPriority) continue
            const ids = (group?.chunks ?? [])
              .filter((c) => !c.hasRuntime() && c.id != null)
              .map((c) => c.id)
              .sort()
            // Line numbers shift on ordinary edits. Key by import identity.
            const key = createHash("sha256")
              .update(
                JSON.stringify([owner.identifier(), dep.request, block.chunkName, dep.attributes])
              )
              .digest("hex")
              .slice(0, 20)
            keys.set(block, key)
            groups.set(key, ids)
          }
        }
      })

      // Use the bundled Webpack's blockPromise for workers, context imports,
      // magic priorities and all other non-standard dependency blocks.
      const nativePromise = runtimeTemplate.blockPromise.bind(runtimeTemplate)
      runtimeTemplate.blockPromise = (options) => {
        const key = keys.get(options.block)
        if (!key) return nativePromise(options)
        options.runtimeRequirements.add(RuntimeGlobals.ensureChunk)
        return `${RuntimeGlobals.require}.cogniaImport(${JSON.stringify(key)})`
      }

      class AsyncChunksRuntime extends RuntimeModule {
        generate() {
          const reachable = new Set(Array.from(this.chunk.getAllReferencedChunks(), (c) => c.id))
          const entries = [...groups]
            .filter(([, ids]) => ids.every((id) => reachable.has(id)))
            .sort(([a], [b]) => a.localeCompare(b))
          // Thousands of imports reuse the same long chunk names.
          const names = new Map()
          const table = Object.create(null)
          for (const [key, ids] of entries) {
            table[key] = ids.map((id) => {
              if (!names.has(id)) names.set(id, names.size)
              return names.get(id)
            })
          }
          return `var names = ${JSON.stringify([...names.keys()])};
var imports = ${JSON.stringify(table)};
${RuntimeGlobals.require}.cogniaImport = function(key) {
  return Promise.all(imports[key].map(function(i) { return ${RuntimeGlobals.ensureChunk}(names[i]) }));
};`
        }
      }

      hooks.runtimeRequirementInTree.for(RuntimeGlobals.ensureChunk).tap(plugin, (chunk) => {
        compilation.addRuntimeModule(chunk, new AsyncChunksRuntime("Cognia async chunks"))
      })
    })
  },
}
