/**
 * One message while Streamdown draws it: the blocks its text is cut into, the
 * definitions each block needs, and the names of its anchors.
 *
 * Streamdown renders every block as its own tree and hands a block only its own
 * source. The document sits where Streamdown asks for the blocks
 * (`parseMarkdownIntoBlocksFn`), so what the blocks share is worked out once
 * per frame from the very text they render.
 */

import { parseMarkdownIntoBlocks, type StreamdownProps } from "streamdown"

import {
  createIncrementalMarkdownBlockParser,
  createMarkdownReferenceLinker,
  splitMarkdownBlocks,
} from "@/components/chat/incremental-markdown-blocks"

import type { ChatStreamdownConfig } from "./chat-streamdown-config"
import { unshieldMath } from "./latex-math"
import {
  anchorScope,
  chatRemarkRehypeOptions,
  createMessageAnchorIndex,
  withMessageAnchors,
  type AnchorNames,
} from "./message-anchors"

/** The prop Streamdown carries the document to every block in. */
export const STREAMING_DOCUMENT_PROP = "chatDocument"

export interface StreamingDocument {
  /** Prefix of every id in the message. */
  readonly scope: string
  /** Cut a text into the sources of the trees that draw it. */
  parse(text: string): string[]
  /** Does tree `index` gather the message's footnotes, and the blocks around them? */
  holdsFootnotes(index: number): boolean
  /** Names for tree `index`, or `null` when it holds no anchor. Stable while they are equal. */
  namesOf(index: number): AnchorNames | null
  /** Called when the names of trees already drawn change; see {@link publish}. */
  subscribe(listener: () => void): () => void
  /** Tell the blocks, once a parse has been committed. */
  publish(): void
  /** What Streamdown takes for this message besides the shared configuration. */
  props(config: ChatStreamdownConfig): StreamingDocumentProps
}

export type StreamingDocumentProps = Required<
  Pick<
    StreamdownProps,
    "parseMarkdownIntoBlocksFn" | "rehypePlugins" | "remarkRehypeOptions" | "remend"
  >
> & { "data-anchor-scope": string; [STREAMING_DOCUMENT_PROP]: StreamingDocument }

/** The blocks of a growing text, each with the definitions it refers to. */
export function createLinkedBlockParser(): (text: string) => {
  contents: string[]
  footnotes: number
} {
  const split = createIncrementalMarkdownBlockParser((text) =>
    splitMarkdownBlocks(text, parseMarkdownIntoBlocks)
  )
  const link = createMarkdownReferenceLinker()
  return (text) => link(split(text))
}

/** `id` names the message (or the part of it) and prefixes every id in it. */
export function createStreamingDocument(id: string): StreamingDocument {
  const scope = anchorScope(id)
  const parseLinked = createLinkedBlockParser()
  const anchors = createMessageAnchorIndex()
  const listeners = new Set<() => void>()
  const propsByConfig = new WeakMap<ChatStreamdownConfig, StreamingDocumentProps>()
  let footnotes = -1
  let renamed = false

  const document: StreamingDocument = {
    scope,
    parse(text) {
      const linked = parseLinked(unshieldMath(text))
      footnotes = linked.footnotes
      if (anchors.update(linked.contents)) renamed = true
      return linked.contents
    },
    holdsFootnotes: (index) => index === footnotes,
    namesOf: anchors.namesOf,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    publish() {
      if (!renamed) return
      renamed = false
      for (const listener of listeners) listener()
    },
    props(config) {
      let props = propsByConfig.get(config)
      if (!props) {
        props = {
          [STREAMING_DOCUMENT_PROP]: document,
          "data-anchor-scope": scope,
          parseMarkdownIntoBlocksFn: document.parse,
          rehypePlugins: withMessageAnchors(config.rehypePlugins, { scope }),
          remarkRehypeOptions: chatRemarkRehypeOptions,
          remend: config.remend,
        }
        propsByConfig.set(config, props)
      }
      return props
    },
  }
  return document
}
