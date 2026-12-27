import { githubRefOf } from "./github-ref"

const linked = (externalId: string, over: Record<string, unknown> = {}) => ({
  provider: "github",
  externalId,
  ...over,
})

describe("githubRefOf", () => {
  it("reads an imported issue's link, which never writes githubRef", () => {
    expect(
      githubRefOf({ externalRefs: [linked("o/r#1", { url: "https://github.com/o/r/issues/1" })] })
    ).toEqual({ repoFullName: "o/r", number: 1, htmlUrl: "https://github.com/o/r/issues/1" })
    expect(githubRefOf({ externalRefs: [linked("o/r#2")] })?.htmlUrl).toBe(
      "https://github.com/o/r/issues/2"
    )
  })

  it("prefers the link a person chose when there are several", () => {
    const externalRefs = [linked("o/r#1"), linked("o/r#2")]
    expect(githubRefOf({ externalRefs })?.number).toBe(1)
    expect(
      githubRefOf({
        externalRefs,
        githubRef: { repoFullName: "o/r", number: 2, htmlUrl: "u" },
      })?.number
    ).toBe(2)
  })

  it("answers nothing for a departed, foreign or missing link", () => {
    expect(githubRefOf({ externalRefs: [linked("o/r#1", { departedAt: 5 })] })).toBeUndefined()
    expect(
      githubRefOf({ externalRefs: [{ provider: "github-pr", externalId: "o/r#1" }] })
    ).toBeUndefined()
    expect(githubRefOf({})).toBeUndefined()
  })
})
