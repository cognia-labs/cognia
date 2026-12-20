/**
 * Tests for lib/connectors/adapters/lark/result-card.ts — the Card 2.0
 * "result card" for completed ai-run answers.
 */

import {
  buildLarkResultCard,
  buildLarkResultCardSegment,
  buildLarkRetriedResultCard,
  withLarkResultCard,
  isLarkResultTemplatePayload,
  type LarkResultCardInput,
} from "./result-card"
import type { MessageSegment } from "@cognia/plugin-contract/types/connectors/segment"

type CardElement = Record<string, unknown>

function elements(card: Record<string, unknown>): CardElement[] {
  return (card.body as { elements: CardElement[] }).elements
}

function markdownTexts(card: Record<string, unknown>): string[] {
  return elements(card)
    .filter((el) => el.tag === "markdown")
    .map((el) => String(el.content))
}

const BASE: LarkResultCardInput = { answer: "All done.", status: "done" }

it("builds a fixed-version template with a safe built-in fallback only on success", () => {
  const presentation = {
    resultTemplateEnabled: true,
    resultTemplateId: "AA_template",
    resultTemplateVersion: "1.0.0",
    showQuote: false,
    showElapsed: false,
  }
  const segment = buildLarkResultCardSegment({
    ...BASE,
    answer: "<at id=all>everyone</at>",
    quote: "private question",
    elapsedMs: 999,
    detailsUrl: "javascript:alert(1)",
    presentation,
  })
  if (segment.type !== "card" || !isLarkResultTemplatePayload(segment.card.payload))
    throw new Error("expected template")
  expect(segment.card.payload.data).toMatchObject({
    template_id: "AA_template",
    template_version_name: "1.0.0",
    template_variable: { status: "done", quote: "", elapsed_ms: 0, details_url: "" },
  })
  expect(segment.card.payload.data.template_variable.answer).not.toContain("<at")
  expect(segment.card.payload.fallback.schema).toBe("2.0")
  expect(segment.card.payload.fallback.config).toMatchObject({ width_mode: "fill" })
  for (const status of ["error", "interrupted"] as const) {
    const special = buildLarkResultCardSegment({ ...BASE, status, presentation })
    expect(special.type === "card" && isLarkResultTemplatePayload(special.card.payload)).toBe(false)
  }
  expect(isLarkResultTemplatePayload(null)).toBe(false)
  expect(isLarkResultTemplatePayload({ type: "template", data: {} })).toBe(false)
})

it("applies responsive answer text and header decorations without changing markdown", () => {
  const card = buildLarkResultCard({
    ...BASE,
    presentation: {
      subtitle: "Weekly report",
      headerTags: "team,report",
      headerIconKey: "img_v3_test",
      mobileTextSize: "heading-4",
    },
  })
  expect(card.header).toMatchObject({
    title: { content: "回复" },
    subtitle: { content: "Weekly report" },
    text_tag_list: [
      { tag: "text_tag", text: { tag: "plain_text", content: "team" }, color: "neutral" },
      { tag: "text_tag", text: { tag: "plain_text", content: "report" }, color: "neutral" },
    ],
  })
  expect(elements(card).find((el) => el.element_id === "answer")).toMatchObject({
    content: BASE.answer,
    text_size: "cognia-body",
  })
})

describe("buildLarkResultCard — card shape", () => {
  it.each(["done", "error", "interrupted"] as const)(
    "uses fill by default and preserves selected widths for %s cards",
    (status) => {
      expect(buildLarkResultCard({ ...BASE, status }).config).toMatchObject({ width_mode: "fill" })
      for (const width of ["default", "compact", "fill"] as const) {
        expect(
          buildLarkResultCard({ ...BASE, status, presentation: { width } }).config
        ).toMatchObject({ width_mode: width })
      }
    }
  )

  it("applies saved appearance and quote/footer visibility without dropping the answer", () => {
    const card = buildLarkResultCard({
      ...BASE,
      quote: "Question",
      presentation: {
        theme: "purple",
        density: "compact",
        width: "fill",
        title: "Release",
        showQuote: false,
        showFooter: false,
      },
    })
    expect(card.header).toMatchObject({ title: { content: "Release" }, template: "purple" })
    expect(card.config).toMatchObject({ width_mode: "fill" })
    expect(card.body).toMatchObject({ padding: "8px", vertical_spacing: "4px" })
    expect(
      elements(card).some((el) => el.element_id === "quote" || el.element_id === "footer")
    ).toBe(false)
    expect(elements(card).some((el) => el.element_id === "answer")).toBe(true)
    expect(
      buildLarkResultCard({ ...BASE, status: "error", presentation: { theme: "purple" } }).header
    ).toMatchObject({ template: "red" })
  })
  it("emits schema 2.0 with update_multi + answer summary", () => {
    const card = buildLarkResultCard(BASE)
    expect(card.schema).toBe("2.0")
    const config = card.config as Record<string, unknown>
    expect(config.update_multi).toBe(true)
    expect((config.summary as { content: string }).content).toBe("All done.")
    expect(config.width_mode).toBe("fill")
  })

  it("omits the header for the terminal done card", () => {
    expect(buildLarkResultCard(BASE).header).toBeUndefined()
  })

  it("error status gets a red header", () => {
    const card = buildLarkResultCard({ ...BASE, status: "error" })
    const header = card.header as Record<string, unknown>
    expect(header.template).toBe("red")
    expect((header.title as { content: string }).content).toBe("出错了")
    expect(header.icon).toMatchObject({ tag: "standard_icon", token: "error_filled" })
    expect(
      (
        buildLarkResultCard({ ...BASE, status: "error", locale: "en" }).header as {
          title: { content: string }
        }
      ).title.content
    ).toBe("Something went wrong")
  })

  it("interrupted status gets an orange header with the stop icon and fill width", () => {
    const card = buildLarkResultCard({ ...BASE, status: "interrupted" })
    const header = card.header as Record<string, unknown>
    expect(header.template).toBe("orange")
    expect((header.title as { content: string }).content).toBe("任务已停止")
    expect(header.icon).toMatchObject({ token: "stop_outlined" })
    const config = card.config as Record<string, unknown>
    expect(config.width_mode).toBe("fill")
    // The header says it stopped; the body does not repeat it above the answer.
    expect(elements(card)[0].element_id).toBe("answer")
  })

  it("falls back to a summary title in the reader's language when the answer is empty", () => {
    const card = buildLarkResultCard({ answer: "   ", status: "done" })
    const config = card.config as Record<string, unknown>
    expect((config.summary as { content: string }).content).toBe("回复")
    const english = buildLarkResultCard({ answer: "", status: "done", locale: "en-US" })
    expect(
      ((english.config as Record<string, unknown>).summary as { content: string }).content
    ).toBe("Reply")
    // An empty answer still yields a body element rather than a bare footer.
    expect(elements(card).some((el) => el.element_id === "answer")).toBe(true)
  })

  it("uses the literal first 60 answer characters as the summary", () => {
    const card = buildLarkResultCard({
      answer: "See ![architecture diagram](https://cdn.example.com/a.png) for details",
      status: "done",
    })
    const config = card.config as Record<string, unknown>
    expect((config.summary as { content: string }).content).toBe(
      "See ![architecture diagram](https://cdn.example.com/a.png) for".slice(0, 60)
    )
    // Exactly 60 chars for a long answer.
    const long = buildLarkResultCard({ answer: "x".repeat(100), status: "done" })
    expect(((long.config as Record<string, unknown>).summary as { content: string }).content).toBe(
      "x".repeat(60)
    )
  })
})

describe("buildLarkResultCard — quote element", () => {
  it("renders the quote as a `> 回复：` blockquote before the answer", () => {
    const card = buildLarkResultCard({ ...BASE, quote: "ship it" })
    const quote = elements(card).find((el) => el.element_id === "quote")
    expect(quote).toMatchObject({ tag: "markdown", content: "> 回复：ship it" })
    expect(elements(card).indexOf(quote!)).toBe(0)
  })

  it("collapses whitespace to one line and clamps at 120 chars", () => {
    const card = buildLarkResultCard({ ...BASE, quote: "line one\n\n  line   two\ta" })
    const quote = elements(card).find((el) => el.element_id === "quote")
    expect(quote!.content).toBe("> 回复：line one line two a")

    const long = buildLarkResultCard({ ...BASE, quote: "x".repeat(200) })
    const longQuote = elements(long).find((el) => el.element_id === "quote")!
    const quotedText = String(longQuote.content).replace("> 回复：", "")
    expect(quotedText.length).toBe(120)
    expect(quotedText.endsWith("…")).toBe(true)
  })

  it("escapes <, > and & so quoted text cannot mint a mention or break out", () => {
    const card = buildLarkResultCard({ ...BASE, quote: "hey <at id=ou_evil></at> & <b>" })
    const quote = elements(card).find((el) => el.element_id === "quote")!
    expect(quote.content).toBe("> 回复：hey &lt;at id=ou_evil&gt;&lt;/at&gt; &amp; &lt;b&gt;")
    expect(String(quote.content)).not.toContain("<at")
  })

  it("omits the quote element entirely when quote is missing or blank", () => {
    expect(elements(buildLarkResultCard(BASE)).some((el) => el.element_id === "quote")).toBe(false)
    expect(
      elements(buildLarkResultCard({ ...BASE, quote: "   " })).some(
        (el) => el.element_id === "quote"
      )
    ).toBe(false)
  })
})

describe("buildLarkResultCard — answer splitting", () => {
  it("keeps a short answer in a single `answer` markdown element", () => {
    const card = buildLarkResultCard(BASE)
    const answers = elements(card).filter((el) => String(el.element_id).startsWith("answer"))
    expect(answers).toHaveLength(1)
    expect(answers[0]).toMatchObject({
      tag: "markdown",
      element_id: "answer",
      content: "All done.",
    })
  })

  it("splits long answers at blank-line boundaries, each element ≤3000 chars", () => {
    const para = "p".repeat(2000)
    const card = buildLarkResultCard({ answer: `${para}\n\n${para}\n\n${para}`, status: "done" })
    const answers = elements(card).filter(
      (el) => el.tag === "markdown" && String(el.element_id).startsWith("answer")
    )
    expect(answers.length).toBeGreaterThan(1)
    for (const el of answers) {
      expect(String(el.content).length).toBeLessThanOrEqual(3000)
    }
    // Packed greedily: 2000+2000 doesn't fit, so each paragraph lands alone.
    expect(answers.map((el) => String(el.content))).toEqual([para, para, para])
    expect(answers.map((el) => el.element_id)).toEqual(["answer", "answer_1", "answer_2"])
  })

  it("hard-cuts an unbreakable oversized line as a last resort", () => {
    const card = buildLarkResultCard({ answer: "x".repeat(6500), status: "done" })
    const answers = elements(card).filter(
      (el) => el.tag === "markdown" && String(el.element_id).startsWith("answer")
    )
    expect(answers.map((el) => String(el.content).length)).toEqual([3000, 3000, 500])
  })
})

describe("buildLarkResultCard — image extraction", () => {
  it("emits an img element with the raw URL as img_key placeholder, in place", () => {
    const card = buildLarkResultCard({
      answer: "before\n\n![diagram](https://cdn.example.com/d.png)\n\nafter",
      status: "done",
    })
    const els = elements(card)
    const imgIndex = els.findIndex((el) => el.tag === "img")
    expect(imgIndex).toBeGreaterThan(0)
    expect(els[imgIndex]).toMatchObject({
      tag: "img",
      element_id: "answer_img_0",
      img_key: "https://cdn.example.com/d.png",
      alt: { tag: "plain_text", content: "diagram" },
    })
    // Text either side stays markdown, in order (content is verbatim —
    // surrounding blank lines ride along inside the element).
    expect(String(els[imgIndex - 1].content).trim()).toBe("before")
    expect(String(els[imgIndex + 1].content).trim()).toBe("after")
  })

  it("handles data: URLs and file-path sources as img placeholders", () => {
    const card = buildLarkResultCard({
      answer:
        "![inline](data:image/png;base64,AQID) and ![local](/tmp/shot.png) and ![rel](./out.webp) and ![home](~/pic.jpg) and ![bare](chart.gif)",
      status: "done",
    })
    const imgs = elements(card).filter((el) => el.tag === "img")
    expect(imgs.map((el) => el.img_key)).toEqual([
      "data:image/png;base64,AQID",
      "/tmp/shot.png",
      "./out.webp",
      "~/pic.jpg",
      "chart.gif",
    ])
    expect(imgs.map((el) => el.element_id)).toEqual([
      "answer_img_0",
      "answer_img_1",
      "answer_img_2",
      "answer_img_3",
      "answer_img_4",
    ])
  })

  it("leaves non-qualifying spans as literal markdown", () => {
    const card = buildLarkResultCard({
      answer:
        "![f](mailto:a@b.c) ![t](not-an-image) ![w](ftp://x/y.md) ![](https://ok.example.com/i.png)",
      status: "done",
    })
    const imgs = elements(card).filter((el) => el.tag === "img")
    expect(imgs).toHaveLength(1)
    expect(imgs[0].img_key).toBe("https://ok.example.com/i.png")
    // Default alt text when the span has none.
    expect((imgs[0].alt as { content: string }).content).toBe("image")
    const md = markdownTexts(card).join("\n")
    expect(md).toContain("![f](mailto:a@b.c)")
    expect(md).toContain("![t](not-an-image)")
    expect(md).toContain("![w](ftp://x/y.md)")
  })
})

describe("buildLarkResultCard — footer", () => {
  const findByElementId = (list: CardElement[], id: string): CardElement | undefined => {
    for (const el of list) {
      if (el.element_id === id) return el
      if (Array.isArray(el.columns)) {
        for (const col of el.columns as Array<{ elements?: CardElement[] }>) {
          const hit = col.elements ? findByElementId(col.elements, id) : undefined
          if (hit) return hit
        }
      }
    }
    return undefined
  }
  const footerContent = (card: Record<string, unknown>): string | undefined => {
    return findByElementId(elements(card), "footer")?.content as string | undefined
  }

  it("omits the footer entirely when there is nothing to say", () => {
    const card = buildLarkResultCard(BASE)
    expect(elements(card).some((el) => el.tag === "hr" || el.element_id === "footer")).toBe(false)
  })

  it("splits initiator mention left and elapsed + sidebar details link right beneath a hairline divider", () => {
    const card = buildLarkResultCard({
      ...BASE,
      initiatorOpenId: "ou_abc123",
      detailsUrl: "https://app.example.com/agent-runs?run=r1",
      elapsedMs: 4230,
    })
    const els = elements(card)
    expect(els.some((el) => el.tag === "hr")).toBe(true)
    const row = els.find((el) => el.element_id === "footer_row")
    expect(row).toMatchObject({ tag: "column_set", flex_mode: "none" })
    // The mention stays outside any <font>, where it would not render as one.
    expect(footerContent(card)).toBe("<at id=ou_abc123></at>")
    const meta = findByElementId(els, "footer_meta")?.content as string
    expect(meta).toContain("<font color='grey'>用时 4.2s</font>")
    expect(meta).toContain(
      "[查看详情](https://applink.feishu.cn/client/web_url/open?mode=sidebar-semi&width=800&url=https%3A%2F%2Fapp.example.com%2Fagent-runs%3Frun%3Dr1)"
    )
  })

  it("softens markdown tables beyond Feishu's 5-table card ceiling and supports scheduled attribution", () => {
    const sixTables = Array.from({ length: 6 }, (_, i) => `| H${i} |\n| --- |\n| V${i} |`).join(
      "\n\n"
    )
    const card = buildLarkResultCard({
      answer: sixTables,
      status: "done",
      scheduledTaskSource: { label: "每日发布巡检", url: "https://app.example.com/tasks/t1" },
    })
    const md = markdownTexts(card).join("\n")
    expect((md.match(/\| --- \|/g) ?? []).length).toBe(5)
    expect(JSON.stringify(card)).toContain("消息来自定时任务")
    expect(JSON.stringify(card)).toContain("每日发布巡检")
  })

  it.each([
    ["bad-id", undefined],
    ["ou_valid9", "<at id=ou_valid9></at>"],
  ])("gates the at-mention on the open_id shape (%s)", (openId, expected) => {
    const card = buildLarkResultCard({ ...BASE, initiatorOpenId: openId, elapsedMs: 1 })
    const content = footerContent(card)!
    if (expected) expect(content).toContain(expected)
    else expect(content).not.toContain("<at")
  })

  it("drops a non-http(s) details link", () => {
    const card = buildLarkResultCard({
      ...BASE,
      detailsUrl: "javascript:alert(1)",
      elapsedMs: 500,
    })
    const content = footerContent(card)!
    expect(content).not.toContain("javascript:")
    expect(content).toBe("<font color='grey'>用时 0.5s</font>")
  })

  it("appends the red interrupted marker only for interrupted status", () => {
    const interrupted = buildLarkResultCard({ ...BASE, status: "interrupted" })
    expect(footerContent(interrupted)).toBe("<font color='red'>已被中断</font>")
    const done = buildLarkResultCard({ ...BASE, elapsedMs: 100 })
    expect(footerContent(done)).not.toContain("已被中断")
  })
})

describe("buildLarkResultCard — mention neutralisation", () => {
  it("defuses <at in the answer with a zero-width space, nothing else escaped", () => {
    const card = buildLarkResultCard({
      answer: "ping <at id=ou_everyone></at> and **bold** stays",
      status: "done",
    })
    const md = markdownTexts(card).join("\n")
    expect(md).not.toContain("<at ")
    expect(md).toContain("<\u200Bat id=ou_everyone></at>")
    expect(md).toContain("**bold** stays")
  })
})

describe("buildLarkResultCardSegment / withLarkResultCard", () => {
  it("wraps the payload as a lark card segment", () => {
    const seg = buildLarkResultCardSegment(BASE)
    expect(seg.type).toBe("card")
    if (seg.type !== "card") return
    expect(seg.card.kind).toBe("lark")
    expect((seg.card.payload as Record<string, unknown>).schema).toBe("2.0")
  })

  it("replaces the LAST markdown segment in place, leaving leading segments", () => {
    const a2ui: MessageSegment = {
      type: "a2ui",
      surfaceId: "s1",
      content: { components: {}, dataModel: {}, rootId: "root" },
      plainTextMirror: "surface",
    }
    const segments: MessageSegment[] = [
      a2ui,
      { type: "markdown", md: "first half" },
      { type: "markdown", md: "final answer" },
    ]
    const out = withLarkResultCard(segments, { status: "done", quote: "q" })
    expect(out).toHaveLength(3)
    expect(out[0]).toBe(a2ui)
    expect(out[1]).toEqual({ type: "markdown", md: "first half" })
    const card = out[2]
    expect(card.type).toBe("card")
    if (card.type !== "card") return
    const md = markdownTexts(card.card.payload as Record<string, unknown>)
    expect(md).toContain("final answer")
    expect(md).not.toContain("first half")
    // Input array is not mutated.
    expect(segments[2]).toEqual({ type: "markdown", md: "final answer" })
  })

  it("converts a trailing text segment into the card answer", () => {
    const out = withLarkResultCard([{ type: "text", text: "plain reply" }], { status: "done" })
    expect(out).toHaveLength(1)
    const card = out[0]
    if (card.type !== "card") throw new Error("expected card")
    expect(markdownTexts(card.card.payload as Record<string, unknown>)).toContain("plain reply")
  })

  it("appends the card from fallbackAnswer when no text segment exists", () => {
    const a2ui: MessageSegment = {
      type: "a2ui",
      surfaceId: "s1",
      content: { components: {}, dataModel: {}, rootId: "root" },
      plainTextMirror: "surface",
    }
    const out = withLarkResultCard([a2ui], { status: "done", fallbackAnswer: "recovered" })
    expect(out).toHaveLength(2)
    expect(out[0]).toBe(a2ui)
    expect(out[1].type).toBe("card")
  })

  it("returns the list unchanged when there is nothing to wrap", () => {
    const segments: MessageSegment[] = [{ type: "image", url: "img_v3_x" }]
    expect(withLarkResultCard(segments, { status: "done" })).toBe(segments)
    expect(withLarkResultCard([], { status: "done" })).toEqual([])
  })
})

describe("buildLarkResultCard — Mermaid, pagination, feedback, forward interaction", () => {
  it("enables forward interaction, replaces Mermaid blocks with images, and renders pagination + feedback", () => {
    const card = buildLarkResultCard({
      answer: "架构如下：\n```mermaid\nflowchart LR\n  A[Start] --> B[End]\n```",
      status: "done",
      mermaidImages: { 0: "img_mermaid_1" },
      pagination: {
        page: 1,
        totalPages: 2,
        nextValue: { action: "page", page: 2 },
      },
      feedback: { token: "fb_1", positiveCount: 2 },
    })
    expect((card.config as Record<string, unknown>).enable_forward_interaction).toBe(true)
    const serialized = JSON.stringify(card)
    expect(serialized).toContain('"img_key":"img_mermaid_1"')
    expect(serialized).toContain("第 1 / 2 页")
    expect(serialized).toContain("下一页")
    expect(serialized).toContain("thumbsup_outlined")
    expect(serialized).toContain("thumbdown_outlined")
    const pager = (
      card.body as {
        elements: Array<{ element_id?: string; columns?: Array<{ elements: unknown[] }> }>
      }
    ).elements.find((el) => el.element_id === "answer_pagination")
    expect(pager?.columns).toHaveLength(3)
    expect(pager?.columns?.[0]?.elements).toHaveLength(0)
    expect(pager?.columns?.[2]?.elements).toHaveLength(1)

    const lastPage = buildLarkResultCard({
      answer: "Tail page",
      status: "done",
      pagination: { page: 2, totalPages: 2, prevValue: { action: "page", page: 1 } },
    })
    const lastPager = (
      lastPage.body as {
        elements: Array<{ element_id?: string; columns?: Array<{ elements: unknown[] }> }>
      }
    ).elements.find((el) => el.element_id === "answer_pagination")
    expect(lastPager?.columns).toHaveLength(3)
    expect(lastPager?.columns?.[0]?.elements).toHaveLength(1)
    expect(lastPager?.columns?.[2]?.elements).toHaveLength(0)
  })

  it("renders contextual recovery actions, PII-gated diagnostics, and compact post-retry settled card", () => {
    const errCard = buildLarkResultCard({
      answer: "Upstream timed out.",
      status: "error",
      locale: "zh-CN",
      recovery: {
        kind: "execution",
        tag: "网络超时",
        retryValue: { actionId: "result_retry:r1", action: "retry" },
        newSessionValue: { actionId: "result_new:r1", action: "new_session" },
        diagnostics: "run_id: r1\nerror_code: ETIMEDOUT",
      },
    })
    const errJson = JSON.stringify(errCard)
    expect(errJson).toContain("网络超时")
    expect(errJson).toContain("重试")
    expect(errJson).toContain("开启新会话")
    expect(errJson).toContain("查看诊断信息")
    expect(errJson).toContain("ETIMEDOUT")

    // PII-bearing diagnostics must be withheld from the card body.
    const leakyCard = buildLarkResultCard({
      answer: "Execution failed.",
      status: "error",
      locale: "zh-CN",
      recovery: {
        kind: "execution",
        diagnostics: "user_email: secret.person@company.com\nphone: 13800138000",
      },
    })
    expect(JSON.stringify(leakyCard)).not.toContain("secret.person@company.com")
    expect(JSON.stringify(leakyCard)).not.toContain("查看诊断信息")

    const interruptedCard = buildLarkResultCard({
      answer: "Partial output.",
      status: "interrupted",
      locale: "zh-CN",
      recovery: {
        kind: "interrupted",
        retryValue: { actionId: "result_retry:r2", action: "retry" },
        newSessionValue: { actionId: "result_new:r2", action: "new_session" },
      },
    })
    expect(JSON.stringify(interruptedCard)).toContain("重新执行")
    expect(JSON.stringify(interruptedCard)).toContain("开启新会话")

    const retried = buildLarkRetriedResultCard("zh-CN")
    expect((retried.config as { width_mode?: string }).width_mode).toBe("compact")
    expect(JSON.stringify(retried)).toContain("已提交重试")
    expect(JSON.stringify(retried)).not.toContain('"button"')
  })

  it("elevates late-delivered scheduled digest prefixes into a structured warning callout", () => {
    const zhLate = buildLarkResultCard({
      answer: "_延迟送达 —— 原定 2026/10/20 09:00。_\n\n昨日 CI 通过率 96.4%。",
      status: "done",
      locale: "zh-CN",
    })
    const els = (zhLate.body as { elements: Array<Record<string, unknown>> }).elements
    expect(els[0]).toMatchObject({ tag: "column_set", background_style: "orange-50" })
    expect(JSON.stringify(els[0])).toContain("延迟补发（Catch-up）")
    expect(JSON.stringify(els[0])).toContain("2026/10/20 09:00")
    expect(JSON.stringify(els[1])).toContain("昨日 CI 通过率 96.4%")
    expect(JSON.stringify(els[1])).not.toContain("_延迟送达")

    const enLate = buildLarkResultCard({
      answer: "_Delayed — scheduled for Oct 20, 09:00._\n\nAll checks passed.",
      status: "done",
      locale: "en",
    })
    expect(JSON.stringify(enLate.body)).toContain("Delayed delivery")
    expect(JSON.stringify(enLate.body)).toContain("Oct 20, 09:00")
  })
})
