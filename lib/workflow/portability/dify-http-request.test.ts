import { difyHttpParams } from "./dify-http-request"
import { createDifyReport } from "./dify-issues"
import { createDifyReferences } from "./dify-references"

function translate(data: Record<string, unknown>) {
  const report = createDifyReport()
  const references = createDifyReferences({
    nodes: new Map([
      // Dify names its nodes by timestamp, which reads like a phone number.
      ["1718992681576", { type: "llm", data: {} }],
    ]),
    toolKinds: new Map(),
    variables: new Set(["HOST"]),
    chatflow: false,
    report,
  })
  const params = difyHttpParams(
    { method: "post", url: "https://a.example", retry_config: { retry_enabled: true }, ...data },
    references,
    { path: "node.data" },
    report
  )
  const reasons = [...report.blockers, ...report.warnings].map((issue) => issue.reason)
  return { params, reasons }
}

describe("difyHttpParams", () => {
  it("keeps a plain request plain", () => {
    expect(translate({ headers: "", params: "", body: { type: "none", data: [] } })).toEqual({
      params: { method: "POST", url: "https://a.example", piiGate: "redact" },
      reasons: [],
    })
  })

  it("does not take a node id inside a reference for personal data", () => {
    const { params, reasons } = translate({
      body: { type: "raw-text", data: [{ type: "text", value: "{{#1718992681576.text#}}" }] },
    })
    expect(params.body).toBe('{{ $node["1718992681576"]["completion"] }}')
    expect(reasons).toEqual([])
  })

  it("keeps the content type a header already sets, in the spelling io.http looks for", () => {
    const { params } = translate({
      headers: "content-type: application/vnd.api+json",
      body: { type: "json", data: "{}" },
    })
    expect(params.headers).toEqual({ "Content-Type": "application/vnd.api+json" })
  })

  it("adds the parameters after a query and drops a fragment", () => {
    expect(translate({ url: "{{#env.HOST#}}/a?b=1#top", params: "c: d e" }).params.url).toBe(
      '{{ $vars["HOST"] }}/a?b=1&c=d%20e'
    )
    expect(translate({ params: "flag\n\n: no name\n" }).params.url).toBe("https://a.example?flag=")
  })

  it("reads the form fields of an older export", () => {
    expect(
      translate({ body: { type: "x-www-form-urlencoded", data: "a: 1\nb: 2" } }).params
    ).toMatchObject({
      body: "a=1&b=2",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
    })
  })

  it("sends neither a body nor its content type with GET", () => {
    const { params, reasons } = translate({ method: "GET", body: { type: "json", data: "{}" } })
    expect(params).toEqual({ method: "GET", url: "https://a.example", piiGate: "redact" })
    expect(reasons).toEqual(["httpBodyUnsent"])
  })
})
