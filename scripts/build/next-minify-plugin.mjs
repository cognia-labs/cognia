/**
 * Minifies Rspack's scripts with the SWC in Next, as a Webpack build does. The
 * older SWC in Rspack 2.0.4 changes template literals: `\x00` before a digit
 * becomes a syntax error, and `\\x` after a hex escape loses its backslash. That
 * broke the WASM of the workflow code sandbox without failing the build.
 */
import { availableParallelism } from "node:os"
import { minify } from "next/dist/build/swc/index.js"

const name = "NextMinifyPlugin"

function minifierConcurrency() {
  const capacity = availableParallelism()
  if (process.env.NEXT_PUBLIC_E2E !== "1" || process.env.CI) return capacity
  const threads = Number(process.env.RAYON_NUM_THREADS)
  return Math.min(capacity, Number.isSafeInteger(threads) && threads > 0 ? threads : 2)
}

export class NextMinifyPlugin {
  constructor({ isServer }) {
    // The options Next passes in minify-webpack-plugin.
    this.options = {
      compress: {
        inline: 2,
        global_defs: { "process.env.__NEXT_PRIVATE_MINIMIZE_MACRO_FALSE": false },
      },
      mangle: { reserved: ["AbortSignal"], disableCharFreq: isServer },
      module: "unknown",
      output: { comments: false },
    }
  }

  apply(compiler) {
    const { Compilation, sources } = compiler.webpack
    compiler.hooks.thisCompilation.tap(name, (compilation) => {
      const stage = Compilation.PROCESS_ASSETS_STAGE_OPTIMIZE_SIZE
      compilation.hooks.processAssets.tapPromise({ name, stage }, async (assets) => {
        const scripts = Object.keys(assets)
          .filter((file) => /\.[cm]?js$/.test(file))
          .values()
        // Reading every script at once raises the peak memory by another 1.5 GB.
        const work = async () => {
          for (const file of scripts) {
            if (compilation.getAsset(file).info.minimized) continue
            const { code } = await minify(assets[file].source().toString(), this.options)
            compilation.updateAsset(file, new sources.RawSource(code), { minimized: true })
          }
        }
        await Promise.all(Array.from({ length: minifierConcurrency() }, work))
      })
    })
  }
}
