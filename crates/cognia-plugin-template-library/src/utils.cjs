"use strict"

/**
 * Dedicated CJS library module factory (ADR-0226).
 * Evaluated with the consumer's lifetime-fenced PluginContext.
 *
 * @param {import("@cognia/plugin-sdk").PluginContext} _ctx
 */
module.exports.default = function createLibraryUtils(_ctx) {
  return {
    exports: {
      formatText(input, options) {
        const trimmed = String(input).trim()
        return options && options.uppercase ? trimmed.toUpperCase() : trimmed
      },
    },
    dispose() {
      // Release any consumer-scoped resources here.
    },
  }
}
