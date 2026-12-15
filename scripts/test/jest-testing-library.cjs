/* eslint-disable @typescript-eslint/no-require-imports -- Jest loads this synchronous transformer as CommonJS. */
const { createHash } = require("node:crypto")
const { readFileSync } = require("node:fs")
const { join } = require("node:path")

// Jest caches the bundled source, never the exports. Each sandbox still
// initializes the library against its own document, timers and expect.
let revision
exports.getCacheKey = (source, filename, { config, configString, instrument }) => {
  // A deep dependency can change without changing the package entry point.
  revision ??= createHash("sha256")
    .update(readFileSync(__filename))
    .update(readFileSync(join(config.rootDir, "pnpm-lock.yaml")))
    .digest("hex")
  return createHash("sha256")
    .update(revision)
    .update(configString)
    .update(instrument ? "instrument" : "plain")
    .update(filename)
    .update("\0")
    .update(source)
    .digest("hex")
}

exports.process = (_source, filename) => {
  const { buildSync } = require("esbuild")
  const { outputFiles } = buildSync({
    entryPoints: [filename],
    bundle: true,
    platform: "node",
    format: "cjs",
    // Matchers, user-event and React Testing Library must see the same
    // configured DOM instance. Each retains its own resolved aria-query.
    external: ["@testing-library/dom"],
    write: false,
    outfile: filename + ".bundle.js",
    sourcemap: "external",
  })
  return {
    code: outputFiles.find((file) => file.path.endsWith(".js")).text,
    map: outputFiles.find((file) => file.path.endsWith(".map")).text,
  }
}
