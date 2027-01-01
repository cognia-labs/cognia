/**
 * Type contracts for plugin-contributed message-part renderers.
 *
 * The host keeps the registry in `lib/plugin/api/message-part-renderers.ts`.
 * A plugin adds to it through `manifest.messageRenderers[]` or, at runtime,
 * through `ctx.messagePart.registerPartRenderer`.
 *
 * Granularity is intentionally **per-part**, not per-message. Plugins
 * register a React component keyed on the `part.type` string carried inside
 * `UIMessage.parts[]`. The host owns message chrome (select, copy, regen,
 * delete) — plugins only contribute the inner rendering of unknown / custom
 * part types. See ADR-0026 for the rationale.
 *
 * Permission gate: `extension:ui` (via the existing UI extension permission).
 */

export type { MessagePartRendererProps } from "../../lib/plugin/api/message-part-renderers"

/**
 * One renderer contribution in `manifest.messageRenderers[]`. Lazy factory
 * shape — `entry` is dynamic-imported once, when the host first draws a
 * message part of the declared `partType`.
 */
export interface PluginMessageRendererDef {
  /**
   * The `part.type` string this renderer claims, and its identity: a manifest
   * may claim a type once. When several enabled plugins claim the same type,
   * the one registered last draws it until it is disabled. A renderer this
   * plugin registers at runtime is used before the one in its manifest.
   */
  partType: string
  /** Relative path inside the plugin install root. */
  entry: string
  /**
   * Named export on the entry module: a React component taking
   * `MessagePartRendererProps` (function, class, memo, forwardRef or lazy).
   */
  export: string
  /**
   * Optional human label shown in plugin settings ("Renders Foo blocks").
   */
  label?: string
}
