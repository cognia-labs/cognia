import { resolveChatStreamdownConfig } from "./chat-streamdown-config"
import { shieldMath } from "./latex-math"
import { chatRemarkRehypeOptions, rehypeMessageAnchors } from "./message-anchors"
import { createStreamingDocument } from "./streaming-document"

jest.mock("streamdown", () => ({
  parseMarkdownIntoBlocks: (markdown: string) =>
    markdown.split(/(?<=\n\n)(?!\n)/).filter((block) => block.length > 0),
}))
jest.mock("./streaming-fence-renderers", () => ({
  withStreamingFenceRenderers: (plugins: object) => plugins,
}))

describe("createStreamingDocument", () => {
  it("cuts the completed text into linked blocks and names their anchors", () => {
    const document = createStreamingDocument("m 1")
    const text = "## Setup\n\n[x][a] \\[ b_1\n\\]\n\n## Setup\n\n[a]: http://a"
    const blocks = document.parse(shieldMath(text, true))
    expect(blocks).toEqual([
      "## Setup\n\n",
      "[a]: http://a\n\n[x][a] \\[ b_1\n\\]\n\n",
      "## Setup\n\n",
      "[a]: http://a",
    ])
    expect(document.scope).toBe("m_1")
    expect(document.namesOf(0)).toEqual([["setup", "setup"]])
    expect(document.namesOf(1)).toBeNull()
    expect(document.namesOf(2)).toEqual([["setup", "setup-1"]])
    expect(document.holdsFootnotes(3)).toBe(false)
    document.parse("a[^1]\n\n[^1]: note")
    expect(document.holdsFootnotes(0)).toBe(true)
  })

  it("tells the blocks only when names before the tail may have changed", () => {
    const document = createStreamingDocument("m")
    const listener = jest.fn()
    const unsubscribe = document.subscribe(listener)
    document.parse("## [A][a]\n\n## A\n\n")
    document.parse("## [A][a]\n\n## A\n\nmore")
    document.publish()
    expect(listener).not.toHaveBeenCalled()

    document.parse("## [A][a]\n\n## A\n\n[a]: http://a")
    document.publish()
    document.publish()
    expect(listener).toHaveBeenCalledTimes(1)
    unsubscribe()
    document.parse("## B\n\n## A\n\n")
    document.publish()
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it("hands Streamdown one stable set of props per configuration", () => {
    const document = createStreamingDocument("m")
    const streamdown = resolveChatStreamdownConfig()
    const props = document.props(streamdown)
    expect(props).toEqual({
      chatDocument: document,
      "data-anchor-scope": "m",
      parseMarkdownIntoBlocksFn: document.parse,
      rehypePlugins: [...streamdown.rehypePlugins, [rehypeMessageAnchors, { scope: "m" }]],
      remarkRehypeOptions: chatRemarkRehypeOptions,
      remend: streamdown.remend,
    })
    expect(document.props(streamdown)).toBe(props)
    expect(document.props(resolveChatStreamdownConfig({ math: false }))).not.toBe(props)
  })
})
