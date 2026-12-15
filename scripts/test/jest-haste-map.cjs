/* eslint-disable @typescript-eslint/no-require-imports -- Jest loads hasteMapModulePath with require(). */
const { createRequire } = require("node:module")
const { isDeepStrictEqual } = require("node:util")

// Use the same jest-haste-map version as the pinned Jest toolchain under pnpm.
const { default: HasteMap } = createRequire(require.resolve("@jest/test-sequencer"))(
  "jest-haste-map"
)
const pending = new Set()

module.exports = class SharedHasteMap {
  static getCacheFilePath = HasteMap.getCacheFilePath
  static getModuleMapFromJSON = HasteMap.getModuleMapFromJSON

  constructor(options) {
    // The project id namespaces the disk cache. Neither it nor the logger
    // affects the file list. Compare every other input, including regex flags.
    this.inputs = { ...options, id: undefined, console: undefined }
    this.instance = HasteMap.create({ ...options, hasteMapModulePath: undefined })
  }

  async build() {
    this.map = await this.instance
    // Watchers maintain mutable indexes and independent change listeners.
    if (this.inputs.watch) return this.map.build()

    for (const job of pending) {
      if (isDeepStrictEqual(job.inputs, this.inputs)) return job.result
    }
    const job = { inputs: this.inputs, result: this.map.build() }
    pending.add(job)
    try {
      return await job.result
    } finally {
      // A later invocation in the same process must crawl again, even on failure.
      pending.delete(job)
    }
  }

  // Jest registers change listeners synchronously after awaiting build().
  on(event, handler) {
    this.map.on(event, handler)
  }
}
