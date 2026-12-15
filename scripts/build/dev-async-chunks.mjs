import { createHash } from "node:crypto"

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
