import { isUiInspectionTool, VISUAL_EVIDENCE_MAX_BYTES, visualEvidenceOf } from "./visual-evidence"

const PNG = "iVBORw0KGgo="
const JPEG = "/9j/4AAQ"

function shot(result: unknown, over: Record<string, unknown> = {}) {
  return visualEvidenceOf({
    type: "tool-result",
    toolName: "mcp__cognia-plugin-tools__browser_screenshot",
    result,
    isError: false,
    ...over,
  })
}

describe("visualEvidenceOf", () => {
  it.each([
    ["an MCP image block", [{ type: "image", data: PNG, mimeType: "image/png" }]],
    [
      "an Anthropic image block",
      {
        content: [
          { type: "image", source: { type: "base64", media_type: "image/png", data: PNG } },
        ],
      },
    ],
    ["a data URL", { dataUrl: `data:image/png;base64,${PNG}` }],
    ["a Codex input image", [{ type: "inputImage", imageUrl: `data:image/png;base64,${PNG}` }]],
    ["JSON text", JSON.stringify([{ type: "image", data: PNG, mimeType: "image/png" }])],
  ])("reads %s", (_name, result) => {
    expect(shot(result)).toMatchObject({ mimeType: "image/png" })
  })

  it("names the type its bytes have, not the declared one", () => {
    expect(shot([{ type: "image", data: JPEG, mimeType: "image/png" }])?.mimeType).toBe(
      "image/jpeg"
    )
  })

  it.each([
    ["a failed capture", [{ type: "image", data: PNG }], { isError: true }],
    ["a tool that took no picture", [{ type: "image", data: PNG }], { toolName: "Read" }],
    ["text called an image", [{ type: "image", data: btoa("hello"), mimeType: "image/png" }], {}],
    ["broken base64", [{ type: "image", data: "%%%", mimeType: "image/png" }], {}],
    ["a path to a file", { path: "/tmp/shot.png" }, {}],
    [
      "an oversized picture",
      [{ type: "image", data: PNG + "A".repeat(VISUAL_EVIDENCE_MAX_BYTES * 2) }],
      {},
    ],
  ])("takes nothing from %s", (_name, result, over) => {
    expect(shot(result, over)).toBeUndefined()
  })

  it("counts a computer tool only when it was asked for a screenshot", () => {
    const result = [{ type: "image", data: PNG }]
    expect(shot(result, { toolName: "computer", input: { action: "screenshot" } })).toBeDefined()
    expect(shot(result, { toolName: "computer", input: { action: "click" } })).toBeUndefined()
  })
})

describe("isUiInspectionTool", () => {
  it.each([
    "browser_navigate",
    "mcp__playwright__browser_click",
    "terminal_browser_open",
    "computer",
  ])("%s leaves the workspace alone", (name) => expect(isUiInspectionTool(name)).toBe(true))
  it.each(["Bash", "Edit", "browser_download", "mcp__cognia__browser_pdf", "rebrowser_x"])(
    "%s may change it",
    (name) => expect(isUiInspectionTool(name)).toBe(false)
  )
})
