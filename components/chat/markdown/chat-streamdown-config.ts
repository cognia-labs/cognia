/**
 * Streamdown's half of the chat Markdown configuration, derived from the
 * same resolved object `MarkdownRenderer` reads: the plugin set for the knobs
 * with the app's fence renderers (mermaid, inline charts, diffs, A2UI), the
 * sanitize and URL policy, and line numbers. Kept apart from
 * `chat-markdown-config.ts` so the react-markdown branch does not load
 * Streamdown's renderers.
 *
 * Streamdown surfaces only render trusted text; untrusted text goes through
 * `MarkdownRenderer`.
 */

import "katex/dist/katex.min.css"
import { createMathPlugin } from "@streamdown/math"
import type { PluginConfig, StreamdownProps } from "streamdown"

import { selectStreamdownPlugins } from "./streamdown-plugins"
import type { MessageMarkdownOptions } from "@cognia/plugin-contract/types/appearance/index"

import { resolveChatMarkdownConfig, type ChatMarkdownConfig } from "./chat-markdown-config"
import { remarkChatMath, shieldMath } from "./latex-math"
import { chatMarkdownUrlTransform, chatStreamdownRehypePlugins } from "./rendering-policy"
import { withStreamingFenceRenderers } from "./streaming-fence-renderers"

export interface ChatStreamdownConfig {
  readonly config: ChatMarkdownConfig
  readonly plugins: PluginConfig
  /** Without the anchor step, which needs the message; see `streaming-document.ts`. */
  readonly rehypePlugins: NonNullable<StreamdownProps["rehypePlugins"]>
  readonly urlTransform: NonNullable<StreamdownProps["urlTransform"]>
  readonly lineNumbers: boolean
  /**
   * Streamdown's completion of unfinished Markdown, kept out of formulas. What
   * it hands on is still shielded: the block parser of `streaming-document.ts`
   * undoes that, so the two always go together.
   */
  readonly remend: NonNullable<StreamdownProps["remend"]>
}

/**
 * Streamdown's math plugin with the chat's own syntax (`latex-math.ts`), the
 * one the finished branch parses with. The stock plugin reads neither `$x^2$`
 * nor `\(x^2\)`, so both stayed text while a reply streamed.
 */
export const chatStreamdownMath: NonNullable<PluginConfig["math"]> = {
  ...createMathPlugin(),
  remarkPlugin: remarkChatMath,
}

/** Runs before every completion `remend` ships (their priorities start at 0). */
const shieldedCompletion = (math: boolean): ChatStreamdownConfig["remend"] => ({
  handlers: [{ name: "chat-math", priority: -1, handle: (text) => shieldMath(text, math) }],
})
const completionWithMath = shieldedCompletion(true)
const completionWithoutMath = shieldedCompletion(false)

const derived = new WeakMap<ChatMarkdownConfig, ChatStreamdownConfig>()

const withMath = new WeakMap<PluginConfig, PluginConfig>()

/** The selected set with the chat math plugin in place of the stock one; stable per set. */
function withChatMath(plugins: PluginConfig): PluginConfig {
  if (!plugins.math) return plugins
  let swapped = withMath.get(plugins)
  if (!swapped) {
    swapped = { ...plugins, math: chatStreamdownMath }
    withMath.set(plugins, swapped)
  }
  return swapped
}

export function resolveChatStreamdownConfig(
  markdown?: Partial<MessageMarkdownOptions>
): ChatStreamdownConfig {
  const config = resolveChatMarkdownConfig(markdown)
  const cached = derived.get(config)
  if (cached) return cached
  const { options } = config
  const streamdown: ChatStreamdownConfig = {
    config,
    // The fences the finished branch draws with its own blocks render through
    // the same components while streaming (ADR-0218).
    plugins: withStreamingFenceRenderers(
      withChatMath(
        selectStreamdownPlugins({
          math: config.math,
          mermaid: options.mermaid,
          codeTheme: options.codeTheme,
        })
      ),
      { mermaid: options.mermaid, charts: options.charts, diff: options.diff }
    ),
    rehypePlugins: chatStreamdownRehypePlugins,
    urlTransform: chatMarkdownUrlTransform,
    lineNumbers: options.codeLineNumbers,
    remend: config.math ? completionWithMath : completionWithoutMath,
  }
  derived.set(config, streamdown)
  return streamdown
}
