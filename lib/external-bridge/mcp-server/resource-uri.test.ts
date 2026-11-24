import { parseResourceUri } from "./resource-uri"

describe("parseResourceUri", () => {
  it("parses a resource kind and preserves nested ids", () => {
    expect(parseResourceUri("cognia://skill/project/nested")).toEqual({
      kind: "skill",
      id: "project/nested",
    })
  })

  it.each(["https://example.com", "cognia://", "cognia://skill", "cognia://skill/"])(
    "rejects %s",
    (uri) => expect(parseResourceUri(uri)).toBeUndefined()
  )
})
