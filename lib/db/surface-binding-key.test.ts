import { surfaceBindingKey } from "./surface-binding-key"

describe("surfaceBindingKey", () => {
  it("renders every binding kind as its persisted column value", () => {
    expect(surfaceBindingKey({ kind: "session", sessionId: "main-1" })).toBe("session:main-1")
    expect(surfaceBindingKey({ kind: "canvas-document", documentId: "doc" })).toBe("canvas:doc")
    expect(surfaceBindingKey({ kind: "artifact", artifactId: "a1" })).toBe("artifact:a1")
    expect(surfaceBindingKey({ kind: "workflow", workflowId: "wf" })).toBe("workflow:wf")
    expect(
      surfaceBindingKey({ kind: "project-file", projectId: "p", rootId: "r", relPath: "new.ts" })
    ).toBe("project:p:r:new.ts")
  })

  it("encodes each part, so a separator inside an id cannot collide with another binding", () => {
    expect(
      surfaceBindingKey({
        kind: "project-file",
        projectId: "p",
        rootId: "r",
        relPath: "src/a:b.ts",
      })
    ).toBe("project:p:r:src%2Fa%3Ab.ts")
    expect(surfaceBindingKey({ kind: "session", sessionId: "a:b" })).not.toBe(
      surfaceBindingKey({ kind: "project-file", projectId: "a", rootId: "b", relPath: "" })
    )
  })
})
