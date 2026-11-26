/**
 * @jest-environment jsdom
 */

import { buildScriptedFrameDocument, buildScriptedFramePush } from "./scripted-frame"
import type { ArtifactFrameRuntime } from "../preview-utils"

jest.mock("../react-runtime-loader", () => ({
  transformArtifactJsx: jest.fn(async (code: string) => ({ code: `/*t*/${code}`, isModule: true })),
}))

const runtime: ArtifactFrameRuntime = {
  origin: "http://localhost:3000",
  reactRuntimeUrl: "http://localhost:3000/artifact-runtime/react-runtime.js",
  shellUrl: "http://localhost:3000/artifact-runtime/artifact-shell.js",
}

describe("buildScriptedFrameDocument", () => {
  it("loads the React shell for a React artifact", () => {
    const doc = buildScriptedFrameDocument("react", "function App(){}", runtime)
    expect(doc.srcdoc).toContain(runtime.reactRuntimeUrl)
    expect(doc.srcdoc).toContain(runtime.shellUrl)
    expect(doc.srcdoc).toContain('id="root"')
    expect(doc.scripts).toEqual([])
  })

  it("keeps an interactive page's markup and lifts its scripts out", () => {
    const doc = buildScriptedFrameDocument(
      "interactive",
      "<button id=b>Add</button><script>document.getElementById('b').textContent='Go'</script>",
      runtime
    )
    expect(doc.srcdoc).toContain("Add")
    expect(doc.srcdoc).not.toContain("textContent='Go'")
    expect(doc.scripts.map((script) => script.code).join("\n")).toContain("textContent='Go'")
  })

  it("uses a program the host already compiled", () => {
    const doc = buildScriptedFrameDocument("interactive", "ignored", runtime, {
      html: "<p>precompiled</p>",
      scripts: [{ code: "1" }],
      droppedExternalScripts: [],
    })
    expect(doc.srcdoc).toContain("precompiled")
    expect(doc.scripts).toEqual([{ code: "1" }])
  })
})

describe("buildScriptedFramePush", () => {
  it("transforms React code before it reaches the frame", async () => {
    await expect(buildScriptedFramePush("react", "<App/>", [], 4)).resolves.toEqual({
      type: "render-component",
      code: "/*t*/<App/>",
      isModule: true,
      revision: 4,
    })
  })

  it("sends an interactive page's scripts as they are", async () => {
    await expect(
      buildScriptedFramePush("interactive", "<p/>", [{ code: "a" }, { code: "b", module: true }], 2)
    ).resolves.toEqual({
      type: "run-scripts",
      scripts: [{ code: "a" }, { code: "b", module: true }],
      revision: 2,
    })
  })
})
