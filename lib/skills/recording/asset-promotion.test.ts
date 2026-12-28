import {
  ASSET_PREFIX,
  assetFileName,
  buildResourceDrafts,
  injectImageLinks,
  MAX_PROMOTED_SCREENSHOTS,
  planPromotion,
  type PromotedAsset,
} from "./asset-promotion"
import type { RecordedStepView } from "./step-model"

function view(patch: Partial<RecordedStepView> = {}): RecordedStepView {
  return {
    seq: 1,
    captured: { seq: 1, tsMs: 0, kind: "click", assetId: "asset-1" },
    manual: false,
    excluded: false,
    intent: null,
    verify: null,
    screenshotSelected: true,
    needsIntent: false,
    input: null,
    ...patch,
  }
}

describe("assetFileName", () => {
  it("zero-pads to three digits so a directory listing sorts past 99", () => {
    expect(assetFileName(0)).toBe(`${ASSET_PREFIX}-001.png`)
    expect(assetFileName(9)).toBe(`${ASSET_PREFIX}-010.png`)
    expect(assetFileName(99)).toBe(`${ASSET_PREFIX}-100.png`)
  })
})

describe("planPromotion", () => {
  it("numbers frames the way the draft does, not the way the timeline does now", () => {
    // The draft says 1. A, 2. B. Since then A was excluded and C was added.
    const { assets, skipped } = planPromotion(
      [
        view({ seq: 1, excluded: true }),
        view({ seq: 2, captured: { seq: 2, tsMs: 0, kind: "click", assetId: "b" } }),
        view({ seq: 3, captured: { seq: 3, tsMs: 0, kind: "click", assetId: "c" } }),
      ],
      undefined,
      [1, 2]
    )
    expect(assets).toMatchObject([
      { seq: 2, stepIndex: 1, assetId: "b", path: "assets/recording-step-002.png" },
    ])
    expect(skipped).toBe(1)
  })

  it("plans one asset per selected, included step, in timeline order", () => {
    const { assets, skipped } = planPromotion([
      view({ seq: 1, captured: { seq: 1, tsMs: 0, kind: "click", assetId: "a" } }),
      view({ seq: 2, captured: { seq: 2, tsMs: 1, kind: "click", assetId: "b" } }),
    ])
    expect(assets).toEqual([
      {
        seq: 1,
        stepIndex: 0,
        assetId: "a",
        name: `${ASSET_PREFIX}-001.png`,
        path: `assets/${ASSET_PREFIX}-001.png`,
      },
      {
        seq: 2,
        stepIndex: 1,
        assetId: "b",
        name: `${ASSET_PREFIX}-002.png`,
        path: `assets/${ASSET_PREFIX}-002.png`,
      },
    ])
    expect(skipped).toBe(0)
  })

  it("skips excluded steps, and does not consume a filename for them", () => {
    // The numbering follows the included steps, not the original seqs —
    // otherwise excluding step 1 would leave a gap at `-001`.
    const { assets } = planPromotion([
      view({ seq: 1, excluded: true, captured: { seq: 1, tsMs: 0, kind: "click", assetId: "a" } }),
      view({ seq: 2, captured: { seq: 2, tsMs: 1, kind: "click", assetId: "b" } }),
    ])
    expect(assets).toEqual([
      {
        seq: 2,
        stepIndex: 0,
        assetId: "b",
        name: `${ASSET_PREFIX}-001.png`,
        path: `assets/${ASSET_PREFIX}-001.png`,
      },
    ])
  })

  it("skips deselected screenshots and steps with no frame", () => {
    const { assets } = planPromotion([
      view({ seq: 1, screenshotSelected: false }),
      view({ seq: 2, captured: { seq: 2, tsMs: 1, kind: "click" } }),
      view({ seq: 3, manual: true, captured: null }),
    ])
    expect(assets).toEqual([])
  })

  it("caps the count and reports what was left out", () => {
    const many = Array.from({ length: MAX_PROMOTED_SCREENSHOTS + 3 }, (_, i) =>
      view({ seq: i + 1, captured: { seq: i + 1, tsMs: i, kind: "click", assetId: `a${i}` } })
    )
    const { assets, skipped } = planPromotion(many)
    expect(assets).toHaveLength(MAX_PROMOTED_SCREENSHOTS)
    expect(skipped).toBe(3)
  })

  it("honours an explicit lower cap", () => {
    const { assets, skipped } = planPromotion([view({ seq: 1 }), view({ seq: 2 })], 1)
    expect(assets).toHaveLength(1)
    expect(skipped).toBe(1)
  })
})

describe("buildResourceDrafts", () => {
  const assets: PromotedAsset[] = [
    { seq: 1, stepIndex: 0, assetId: "a", name: "n1.png", path: "assets/n1.png" },
    { seq: 2, stepIndex: 1, assetId: "b", name: "n2.png", path: "assets/n2.png" },
  ]

  it("pairs each asset with its bytes as a base64 png resource", () => {
    const drafts = buildResourceDrafts(
      assets,
      new Map([
        ["a", "AAAA"],
        ["b", "BBBB"],
      ])
    )
    expect(drafts).toEqual([
      {
        kind: "asset",
        seq: 1,
        stepIndex: 0,
        assetId: "a",
        name: "n1.png",
        path: "assets/n1.png",
        content: "AAAA",
        encoding: "base64",
        mimeType: "image/png",
      },
      expect.objectContaining({ path: "assets/n2.png", content: "BBBB" }),
    ])
  })

  it("drops a frame it could not read rather than writing it empty", () => {
    // An `<img>` pointing at a zero-byte resource is worse than no image.
    const drafts = buildResourceDrafts(assets, new Map([["b", "BBBB"]]))
    expect(drafts.map((d) => d.path)).toEqual(["assets/n2.png"])
  })

  it("returns nothing when no bytes were fetched", () => {
    expect(buildResourceDrafts(assets, new Map())).toEqual([])
  })
})

describe("injectImageLinks", () => {
  const alt = (i: number) => `Step ${i + 1}`
  const body = `## Steps

1. Open billing
2. Click Export

## Verify

1. The file downloads.`

  it("puts each link under the step it illustrates", () => {
    const out = injectImageLinks(
      body,
      [
        { seq: 1, stepIndex: 0, assetId: "a", name: "n1.png", path: "assets/n1.png" },
        { seq: 2, stepIndex: 1, assetId: "b", name: "n2.png", path: "assets/n2.png" },
      ],
      alt
    )
    const lines = out.split("\n").filter((l) => l.trim())
    // The three-space continuation indent is what keeps the image inside the
    // list item instead of terminating the ordered list.
    expect(lines).toEqual([
      "## Steps",
      "1. Open billing",
      "   ![Step 1](assets/n1.png)",
      "2. Click Export",
      "   ![Step 2](assets/n2.png)",
      "## Verify",
      "1. The file downloads.",
    ])
  })

  it("never touches numbered lines outside `## Steps`", () => {
    // `## Verify` uses the same numbering for a checklist; an image there would
    // claim a screenshot proves an assertion it was never taken for.
    const out = injectImageLinks(
      body,
      [
        { seq: 1, stepIndex: 0, assetId: "a", name: "n1.png", path: "assets/n1.png" },
        { seq: 2, stepIndex: 1, assetId: "b", name: "n2.png", path: "assets/n2.png" },
        { seq: 3, stepIndex: 2, assetId: "c", name: "n3.png", path: "assets/n3.png" },
      ],
      alt
    )
    expect(out).not.toContain("n3.png")
  })

  it("leaves steps beyond the planned assets alone", () => {
    const out = injectImageLinks(
      body,
      [{ seq: 1, stepIndex: 0, assetId: "a", name: "n1.png", path: "assets/n1.png" }],
      alt
    )
    expect(out).toContain("![Step 1](assets/n1.png)")
    expect(out.match(/!\[/g)).toHaveLength(1)
  })

  it("returns the markdown untouched when nothing was promoted", () => {
    expect(injectImageLinks(body, [], alt)).toBe(body)
  })

  it("preserves the step's own indentation", () => {
    const nested = "## Steps\n\n  1. Indented"
    const out = injectImageLinks(
      nested,
      [{ seq: 1, stepIndex: 0, assetId: "a", name: "n.png", path: "assets/n.png" }],
      alt
    )
    expect(out).toContain("     ![Step 1](assets/n.png)")
  })

  it("matches the heading case-insensitively", () => {
    const out = injectImageLinks(
      "## STEPS\n\n1. Go",
      [{ seq: 1, stepIndex: 0, assetId: "a", name: "n.png", path: "assets/n.png" }],
      alt
    )
    expect(out).toContain("![Step 1](assets/n.png)")
  })
})

describe("matching saved screenshots to the included timeline", () => {
  it("preserves position through exclusions, manual steps, reordering and missing bytes", () => {
    const { assets } = planPromotion([
      view({ seq: 6, excluded: true }),
      view({ seq: 3, screenshotSelected: false }),
      view({ seq: -1, manual: true, captured: null }),
      view({ seq: 5, captured: { seq: 5, tsMs: 0, kind: "click", assetId: "lost" } }),
      view({ seq: 1, captured: { seq: 1, tsMs: 0, kind: "click", assetId: "ok" } }),
    ])
    const saved = buildResourceDrafts(assets, new Map([["ok", "AAAA"]]))
    const markdown = "## Steps\n1. First\n2. Manual\n3. Missing\n4. Last\n## Verify\n1. Check"
    const linked = injectImageLinks(markdown, saved, (i) => "Step " + (i + 1))
    expect(linked).toContain("4. Last\n\n   ![Step 4](assets/recording-step-004.png)")
    expect(linked.match(/!\[/g)).toHaveLength(1)
    expect(linked).not.toContain("recording-step-003")
  })

  it("links the second selected step of a localized manual template", () => {
    const { assets } = planPromotion([view({ screenshotSelected: false }), view({ seq: 2 })])
    const body = "## 步骤\n1. Open\n2. Preview\n## 验证\n1. Verify"
    expect(injectImageLinks(body, assets, (i) => "Step " + (i + 1))).toContain(
      "1. Open\n2. Preview\n\n   ![Step 2](assets/recording-step-002.png)"
    )
  })

  it("does not count nested notes or a separate next steps list as recorded steps", () => {
    const { assets } = planPromotion([view({ screenshotSelected: false }), view({ seq: 2 })])
    const body =
      "## Next Steps\n1. Outside\n## Steps\n1. Open\n   1. Note\n2. Preview\n## Verify\n1. Verify"
    const linked = injectImageLinks(body, assets, (i) => "Step " + (i + 1))
    expect(linked).toContain("2. Preview\n\n   ![Step 2](assets/recording-step-002.png)")
    expect(linked.match(/!\[/g)).toHaveLength(1)
  })
})

it("refreshes recorder links when a saved version is duplicated, preserving hand-written images", () => {
  const { assets } = planPromotion([view({ seq: 1 }), view({ seq: 2 })])
  const body =
    "## Steps\n1. Open\n2. Edit\n\n   ![User image](assets/manual.png)\n## Verify\n1. Check"
  const alt = (i: number) => "Step " + (i + 1)
  const linked = injectImageLinks(body, assets, alt)
  expect(injectImageLinks(linked, assets, alt)).toBe(linked)
  expect(injectImageLinks(linked, assets.slice(1), alt)).toBe(
    injectImageLinks(body, assets.slice(1), alt)
  )
  expect(injectImageLinks(linked, [], alt)).toBe(body)
})

it.each(["\n", "\r\n"])(
  "removes old recorder links after heading or list edits using %j",
  (eol) => {
    const { assets } = planPromotion([view()])
    const alt = () => "Step 1"
    const original = [
      "## Steps",
      "1. Open",
      "   ![Mine](assets/manual.png)",
      "![User reference](assets/recording-step-copy.png)",
      "## Verify",
      "1. Confirm",
    ].join(eol)
    const linked = injectImageLinks(original, assets, alt)
    expect(linked).toContain(
      ["1. Open", "", "   ![Step 1](assets/recording-step-001.png)", ""].join(eol)
    )
    expect(injectImageLinks(linked, assets, alt)).toBe(linked)
    expect(injectImageLinks(linked, [], alt)).toBe(original)
    for (const edit of [
      (s: string) => s.replace("## Steps", "## Procedure"),
      (s: string) => s.replace("1. Open", "- Open"),
    ]) {
      expect(injectImageLinks(edit(linked), [], alt)).toBe(edit(original))
      expect(injectImageLinks(edit(linked), assets, alt)).toBe(edit(original))
    }
  }
)

it("preserves Markdown examples and never binds a screenshot to a fenced list", () => {
  const { assets } = planPromotion([view()])
  const example =
    "```md\n## Steps\n1. Example\n\n   ![example](assets/recording-step-001.png)\n\n```"
  const body = example + "\n## Steps\n1. Real"
  expect(injectImageLinks(body, assets, () => "Real")).toBe(
    body + "\n\n   ![Real](assets/recording-step-001.png)\n"
  )
})
