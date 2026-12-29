import {
  ASSET_PREFIX,
  assetFileName,
  buildResourceDrafts,
  injectImageLinks,
  MAX_PROMOTED_SCREENSHOTS,
  planPromotion,
  stepMarker,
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
  const frame = (seq: number) =>
    view({ seq, captured: { seq, tsMs: 0, kind: "click", assetId: `a${seq}` } })
  const plan = (...seqs: number[]) => planPromotion(seqs.map(frame)).assets
  const path = (n: number) => `assets/recording-step-00${n}.png`
  const lines = (markdown: string) => markdown.split("\n").filter((line) => line.trim())

  it("puts each picture under the step that names it and takes the names out", () => {
    const out = injectImageLinks(
      `## Steps

1. Open billing ${stepMarker(1)}
2. Click Export ${stepMarker(2)}

## Verify

1. The file downloads.`,
      plan(1, 2),
      alt
    )
    // The three-space continuation indent is what keeps the image inside the
    // list item instead of terminating the ordered list.
    expect(lines(out)).toEqual([
      "## Steps",
      "1. Open billing",
      `   ![Step 1](${path(1)})`,
      "2. Click Export",
      `   ![Step 2](${path(2)})`,
      "## Verify",
      "1. The file downloads.",
    ])
  })

  it("follows a step the writer merged, so the ones after it keep their picture", () => {
    const out = injectImageLinks(
      `## Steps\n1. Enter the address ${stepMarker(1, 2)}\n2. Send ${stepMarker(3)}`,
      plan(1, 2, 3),
      alt
    )
    expect(lines(out)).toEqual([
      "## Steps",
      "1. Enter the address",
      `   ![Step 1](${path(1)})`,
      `   ![Step 1](${path(2)})`,
      "2. Send",
      `   ![Step 2](${path(3)})`,
    ])
  })

  it("shows the picture of a step that was split once, at its first part", () => {
    const out = injectImageLinks(
      `## Steps\n1. Open ${stepMarker(1)}\n2. Wait ${stepMarker(1)}\n3. Go ${stepMarker(2)}`,
      plan(1, 2),
      alt
    )
    expect(lines(out)).toEqual([
      "## Steps",
      "1. Open",
      `   ![Step 1](${path(1)})`,
      "2. Wait",
      "3. Go",
      `   ![Step 3](${path(2)})`,
    ])
  })

  it("leaves out the picture of a line the user deleted and moves no other", () => {
    const linked: number[] = []
    const out = injectImageLinks(`## Steps\n1. Send ${stepMarker(2)}`, plan(1, 2), alt, (asset) =>
      linked.push(asset.seq)
    )
    expect(lines(out)).toEqual(["## Steps", "1. Send", `   ![Step 1](${path(2)})`])
    expect(linked).toEqual([2])
  })

  it.each(["Steps", "操作步骤", "Procedure"])("does not depend on the heading %s", (heading) => {
    const out = injectImageLinks(`## ${heading}\n1. Go ${stepMarker(1)}`, plan(1), alt)
    expect(out).toContain(`![Step 1](${path(1)})`)
  })

  it("adds nothing to steps that name no transcript line", () => {
    const body = "## Steps\n1. Open\n2. Send"
    expect(injectImageLinks(body, plan(1, 2), alt)).toBe(body)
  })

  it("takes the names out when there is no picture to show", () => {
    expect(injectImageLinks(`1. Go ${stepMarker(1)}\n   ${stepMarker(2)}\nEnd`, [], alt)).toBe(
      "1. Go\nEnd"
    )
  })

  it("keeps a picture inside an indented step and counts notes as part of it", () => {
    const out = injectImageLinks(
      `## Steps\n  1. Open\n     1. Note ${stepMarker(1)}\n  2. Send ${stepMarker(2)}`,
      plan(1, 2),
      alt
    )
    expect(lines(out)).toEqual([
      "## Steps",
      "  1. Open",
      "     1. Note",
      `     ![Step 1](${path(1)})`,
      "  2. Send",
      `     ![Step 2](${path(2)})`,
    ])
  })

  it("puts a missing frame nowhere, whatever was excluded or reordered", () => {
    const { assets } = planPromotion([
      view({ seq: 6, excluded: true }),
      view({ seq: 3, screenshotSelected: false }),
      view({ seq: -1, manual: true, captured: null }),
      view({ seq: 5, captured: { seq: 5, tsMs: 0, kind: "click", assetId: "lost" } }),
      view({ seq: 1, captured: { seq: 1, tsMs: 0, kind: "click", assetId: "ok" } }),
    ])
    const saved = buildResourceDrafts(assets, new Map([["ok", "AAAA"]]))
    const body = [1, 2, 3, 4].map((n) => `${n}. Step ${stepMarker(n)}`).join("\n")
    expect(injectImageLinks(body, saved, alt)).toBe(
      `1. Step\n2. Step\n3. Step\n4. Step\n\n   ![Step 4](${path(4)})\n`
    )
  })

  it.each(["\n", "\r\n"])(
    "replaces old recorder links and keeps the user's own, using %j",
    (eol) => {
      const body = (picture: string[]) =>
        [
          `1. Open${picture.length ? "" : ` ${stepMarker(1)}`}`,
          ...picture,
          "   ![Mine](assets/manual.png)",
          "![User reference](assets/recording-step-copy.png)",
        ].join(eol)
      const linked = body(["", `   ![Step 1](${path(1)})`, ""])
      expect(injectImageLinks(body([]), plan(1), alt)).toBe(linked)
      expect(injectImageLinks(linked, [], alt)).toBe(body([]).replace(` ${stepMarker(1)}`, ""))
    }
  )

  it("leaves Markdown examples as they are", () => {
    const example = `\`\`\`md\n1. Example ${stepMarker(1)}\n\n   ![example](${path(1)})\n\n\`\`\``
    expect(injectImageLinks(`${example}\n1. Real ${stepMarker(1)}`, plan(1), alt)).toBe(
      `${example}\n1. Real\n\n   ![Step 1](${path(1)})\n`
    )
  })
})
