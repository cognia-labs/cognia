import {
  encodeRequestBody,
  parameterFormat,
  parameterFormatProblem,
  requestBodyKind,
  serializeCookieParameter,
  serializeHeaderParameter,
  serializePathParameter,
  serializeQueryParameter,
  type OpenApiParameterLocation,
  type OpenApiRequestBodyFormat,
} from "./serialize"

const ARRAY = ["blue", "black", "brown"]
const OBJECT = { R: 100, G: 200, B: 150 }

const format = (location: OpenApiParameterLocation, style?: string, explode?: boolean) =>
  parameterFormat(location, { style, explode })

const body = (
  contentType: string,
  encoding: OpenApiRequestBodyFormat["encoding"] = {}
): OpenApiRequestBodyFormat => ({
  contentType,
  kind: requestBodyKind(contentType)!,
  encoding,
})

// The "Style Examples" table of OpenAPI 3.1.1, `color` with each of its values.
describe("OpenAPI parameter styles", () => {
  it.each([
    ["matrix", false, ";color=blue", ";color=blue,black,brown", ";color=R,100,G,200,B,150"],
    ["matrix", true, ";color=blue", ";color=blue;color=black;color=brown", ";R=100;G=200;B=150"],
    ["label", false, ".blue", ".blue,black,brown", ".R,100,G,200,B,150"],
    ["label", true, ".blue", ".blue.black.brown", ".R=100.G=200.B=150"],
    ["simple", false, "blue", "blue,black,brown", "R,100,G,200,B,150"],
    ["simple", true, "blue", "blue,black,brown", "R=100,G=200,B=150"],
  ])("writes a path parameter in style %s, explode %s", (style, explode, text, list, object) => {
    const given = format("path", style, explode)
    expect(serializePathParameter("color", "blue", given)).toBe(text)
    expect(serializePathParameter("color", ARRAY, given)).toBe(list)
    expect(serializePathParameter("color", OBJECT, given)).toBe(object)
  })

  it.each([
    ["form", false, "color=blue,black,brown", "color=R,100,G,200,B,150"],
    ["form", true, "color=blue&color=black&color=brown", "R=100&G=200&B=150"],
    ["spaceDelimited", false, "color=blue%20black%20brown", "color=R%20100%20G%20200%20B%20150"],
    ["pipeDelimited", false, "color=blue%7Cblack%7Cbrown", "color=R%7C100%7CG%7C200%7CB%7C150"],
  ])("writes a query parameter in style %s, explode %s", (style, explode, list, object) => {
    const given = format("query", style, explode)
    expect(serializeQueryParameter("color", ARRAY, given).join("&")).toBe(list)
    expect(serializeQueryParameter("color", OBJECT, given).join("&")).toBe(object)
  })

  it("writes a deep object, and refuses the nesting the specification leaves undefined", () => {
    const given = format("query", "deepObject", true)
    expect(serializeQueryParameter("color", OBJECT, given).join("&")).toBe(
      "color%5BR%5D=100&color%5BG%5D=200&color%5BB%5D=150"
    )
    expect(() => serializeQueryParameter("color", { R: { x: 1 } }, given)).toThrow("nested value")
  })

  it("explodes a form parameter unless told otherwise, and only that style", () => {
    expect(format("query").explode).toBe(true)
    expect(format("cookie").explode).toBe(true)
    expect(format("path").explode).toBe(false)
    expect(format("query", "pipeDelimited").explode).toBe(false)
  })

  it("leaves out undefined values and sends an empty string", () => {
    expect(serializeQueryParameter("q", null, format("query"))).toEqual([])
    expect(serializeQueryParameter("q", [], format("query"))).toEqual([])
    expect(serializeQueryParameter("q", "", format("query"))).toEqual(["q="])
    expect(() => serializePathParameter("id", "", format("path"))).toThrow("must not be empty")
  })

  it("percent-encodes everything reserved, or keeps it with allowReserved", () => {
    expect(serializeQueryParameter("q", "a/b c&d+é(1)", format("query"))).toEqual([
      "q=a%2Fb%20c%26d%2B%C3%A9%281%29",
    ])
    const reserved = parameterFormat("query", { allowReserved: true })
    expect(serializeQueryParameter("q", "a/b?x=%2F&c+[d]#é", reserved)).toEqual([
      "q=a/b?x=%2F%26c%2B%5Bd%5D%23%C3%A9",
    ])
    expect(serializePathParameter("id", "a/b", format("path"))).toBe("a%2Fb")
  })

  it("writes a content parameter as one document", () => {
    const given = { ...format("query"), contentType: "application/json" }
    expect(serializeQueryParameter("filter", { a: [1] }, given)).toEqual([
      "filter=%7B%22a%22%3A%5B1%5D%7D",
    ])
  })

  it("writes headers as they are and refuses what a header cannot carry", () => {
    expect(serializeHeaderParameter("x-ids", ["a b", "c"], format("header"))).toBe("a b,c")
    expect(() => serializeHeaderParameter("x-id", "a\r\nhost: b", format("header"))).toThrow(
      "cannot carry"
    )
    expect(serializeCookieParameter("s", "a;b", format("cookie"))).toBe("s=a%3Bb")
    expect(() => serializeCookieParameter("s", ["a", "b"], format("cookie"))).toThrow()
  })

  it("names the combinations the specification does not define", () => {
    expect(parameterFormatProblem("query", format("query", "pipeDelimited", true))).toBe(
      "style: pipeDelimited, explode: true"
    )
    expect(parameterFormatProblem("query", format("query", "deepObject"), "array")).toBe(
      "style: deepObject, type: array"
    )
    expect(parameterFormatProblem("path", format("path", "form"))).toBe("style: form")
    expect(
      parameterFormatProblem("query", { ...format("query"), contentType: "application/cbor" })
    ).toBe("application/cbor")
    expect(parameterFormatProblem("query", format("query", "deepObject"), "object")).toBeNull()
  })
})

describe("OpenAPI request bodies", () => {
  it.each([
    ["application/json", "json"],
    ["application/merge-patch+json", "json"],
    ["*/*", "json"],
    ["application/x-www-form-urlencoded", "form"],
    ["multipart/form-data", "multipart"],
    ["text/plain; charset=utf-8", "text"],
    ["application/soap+xml", "text"],
    ["application/octet-stream", null],
    ["image/png", null],
    ["multipart/mixed", null],
  ])("encodes %s as %s", (mediaType, kind) => {
    expect(requestBodyKind(mediaType)).toBe(kind)
  })

  it("keeps the declared JSON type and sends text unquoted", () => {
    expect(encodeRequestBody(body("application/merge-patch+json"), { a: null })).toEqual({
      contentType: "application/merge-patch+json",
      body: '{"a":null}',
    })
    expect(encodeRequestBody(body("text/plain"), "hello")).toEqual({
      contentType: "text/plain",
      body: "hello",
    })
    expect(() => encodeRequestBody(body("text/plain"), { a: 1 })).toThrow("must be text")
  })

  it("writes a form with repeated lists, JSON for nested values and RFC 1866 spaces", () => {
    expect(
      encodeRequestBody(body("application/x-www-form-urlencoded"), {
        q: "a b",
        tag: ["x", "y"],
        address: { city: "A+B" },
        skip: null,
      }).body
    ).toBe("q=a+b&tag=x&tag=y&address=%7B%22city%22%3A%22A%2BB%22%7D")
  })

  it("writes a styled form property like a query parameter", () => {
    expect(
      encodeRequestBody(
        body("application/x-www-form-urlencoded", {
          tag: { format: format("query", "form", false) },
          filter: { format: format("query", "deepObject") },
        }),
        { tag: ["x", "y"], filter: { state: "open" } }
      ).body
    ).toBe("tag=x,y&filter%5Bstate%5D=open")
  })

  it("writes multipart parts with the type each property has", () => {
    const encoded = encodeRequestBody(
      body("multipart/form-data", { note: { contentType: "text/markdown" } }),
      { 'na"me': "x", tag: ["a", "b"], meta: { a: 1 }, note: "# Hi" },
      () => "B"
    )
    expect(encoded.contentType).toBe("multipart/form-data; boundary=B")
    expect(encoded.body).toBe(
      [
        '--B\r\nContent-Disposition: form-data; name="na%22me"\r\n\r\nx\r\n',
        '--B\r\nContent-Disposition: form-data; name="tag"\r\n\r\na\r\n',
        '--B\r\nContent-Disposition: form-data; name="tag"\r\n\r\nb\r\n',
        '--B\r\nContent-Disposition: form-data; name="meta"\r\nContent-Type: application/json\r\n\r\n{"a":1}\r\n',
        '--B\r\nContent-Disposition: form-data; name="note"\r\nContent-Type: text/markdown\r\n\r\n# Hi\r\n',
        "--B--\r\n",
      ].join("")
    )
  })
})
