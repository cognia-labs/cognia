/** @jest-environment jsdom */
import {
  createMessageSearch,
  hitAt,
  messageSearchText,
  type MessageSearchHit,
} from "@/lib/chat/message-search"
import type { UIMessage } from "ai"

import { findRenderedMatches, matchOccurrence, readRenderedText } from "./message-search-dom"

// jsdom lays nothing out, so a range has no boxes. Give every range one unless
// it is inside something the page does not display.
beforeAll(() => {
  Range.prototype.getClientRects = function (this: Range) {
    const shown = !this.startContainer.parentElement?.closest("[data-undisplayed]")
    return (shown ? [{}] : []) as unknown as DOMRectList
  }
})

function row(html: string): HTMLElement {
  const element = document.createElement("div")
  element.innerHTML = html
  return element
}

/** The stops a source text has for `query`, and the row it is drawn as. */
function searched(source: string, html: string, query: string) {
  const message = { id: "m", role: "assistant", parts: [{ type: "text", text: source }] }
  const result = createMessageSearch()([message as UIMessage], query)
  const text = messageSearchText(message as UIMessage)
  const element = row(html)
  const find = (position: number) => findRenderedMatches(element, hitAt(result, position)!, text)
  return { find, element, total: result.total }
}

describe("readRenderedText", () => {
  it("joins inline pieces and parts blocks, line breaks and code lines", () => {
    const { text } = readRenderedText(
      row(
        "<p>One <b>bo</b>ld\n  word</p><ul><li>Two</li><li>Three</li></ul>" +
          "<pre><code><span><span>const</span><span> a</span></span><span>let b</span></code></pre>" +
          "a<br>b"
      )
    )
    expect(text).toBe("one bold word two three const a let b a b")
  })

  it("leaves out what is only there for a screen reader or a script", () => {
    const { text } = readRenderedText(
      row('<span class="sr-only">hidden</span><style>x{}</style><p hidden>y</p>shown')
    )
    expect(text).toBe("shown")
  })
})

describe("findRenderedMatches", () => {
  it("spans the pieces an occurrence is split into", () => {
    const { find, element } = searched(
      "Run `npm test` now",
      "<p>Run <code>npm test</code> now</p>",
      "npm test"
    )
    const { active, others } = find(0)
    expect(active?.toString()).toBe("npm test")
    expect(element.contains(active!.startContainer)).toBe(true)
    expect(others).toEqual([])

    const split = searched(
      "const worker = 1",
      "<pre><code><span><span>const</span><span> wor</span><span>ker</span></span></code></pre>",
      "const worker"
    )
    expect(split.find(0).active?.toString()).toBe("const worker")
  })

  it("tells the occurrences of one message apart", () => {
    const { find, total } = searched(
      "one needle two needle three",
      "<p>one needle two needle three</p>",
      "needle"
    )
    expect(total).toBe(2)
    const [first, second] = [find(0), find(1)]
    expect(first.active?.startOffset).toBe(4)
    expect(second.active?.startOffset).toBe(15)
    expect(first.others.map((range) => range.startOffset)).toEqual([15])
    expect(second.others.map((range) => range.startOffset)).toEqual([4])
  })

  it("knows an occurrence by its surroundings when the page shows others too", () => {
    // The source also has the word in a link target, and the row in a tool card.
    const { find, total } = searched(
      "See [the docs](https://docs.example.com/guide) before you deploy the docs today",
      "<div>docs-tool finished reading</div><p>See <a>the docs</a> before you deploy the docs today</p>",
      "docs"
    )
    expect(total).toBe(3)
    const at = (position: number) => find(position).active?.startContainer.textContent
    expect(at(0)).toBe("the docs")
    expect(at(2)).toBe(" before you deploy the docs today")
  })

  it("skips the copy of a code block the page does not display", () => {
    const { find } = searched(
      "const worker = 1",
      '<pre data-undisplayed><code>const worker = 1</code></pre><pre id="shown"><code>const worker = 1</code></pre>',
      "worker"
    )
    const { active, others } = find(0)
    expect(active?.startContainer.parentElement?.closest("#shown")).not.toBeNull()
    expect(others).toEqual([])
  })

  it("does not settle for another occurrence while the right one is not rendered", () => {
    const { find } = searched(
      "First section talks about the needle at length. Much later another needle is discussed here",
      "<p>First section talks about the needle at length.</p><div></div>",
      "needle"
    )
    expect(find(0).active).not.toBeNull()
    expect(find(1).active).toBeNull()
  })

  it("prefers the message's own content to the controls around it", () => {
    const { find } = searched(
      "Copy this",
      '<button>Copy</button><div data-slot="ai-message-content"><p>Copy this</p></div>',
      "copy"
    )
    expect(find(0).active?.startContainer.textContent).toBe("Copy this")
  })
})

describe("matchOccurrence", () => {
  const hit = (ordinal: number, offset: number): MessageSearchHit => ({
    id: "m",
    index: 0,
    needle: "x",
    ordinal,
    offset,
  })

  it("tells repeated lines apart by their order", () => {
    const text = "a line with x in it a line with x in it a line with x in it"
    const places = [12, 32, 52]
    expect(
      places.map((offset, ordinal) => matchOccurrence(text, places, text, hit(ordinal, offset)))
    ).toEqual([0, 1, 2])
  })

  it("has no answer when nothing around it is on the page", () => {
    expect(
      matchOccurrence("something else x entirely", [15], "here is x and there is x", hit(0, 8))
    ).toBe(-1)
  })
})
