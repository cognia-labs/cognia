import {
  isRelativeReadmeTarget,
  readmeRepositoryBase,
  resolveReadmeImage,
  resolveReadmeLink,
} from "./readme-assets"

describe("readmeRepositoryBase", () => {
  it("reads owner and repo from the usual repository spellings", () => {
    expect(readmeRepositoryBase("https://github.com/cognia-labs/cognia-plugins")).toEqual({
      owner: "cognia-labs",
      repo: "cognia-plugins",
      directory: "",
      ref: "HEAD",
    })
    expect(readmeRepositoryBase("git+https://github.com/acme/tool.git")).toMatchObject({
      owner: "acme",
      repo: "tool",
    })
    expect(
      readmeRepositoryBase({ url: "https://github.com/acme/mono", directory: "/plugins/x/" })
    ).toMatchObject({ directory: "plugins/x" })
  })

  it("takes the ref and folder from a tree URL", () => {
    expect(
      readmeRepositoryBase("https://github.com/cognia-labs/cognia-plugins/tree/v0.2.7/plugins/deep")
    ).toEqual({
      owner: "cognia-labs",
      repo: "cognia-plugins",
      directory: "plugins/deep",
      ref: "v0.2.7",
    })
  })

  it("refuses hosts it cannot form raw URLs for and folders that climb out", () => {
    expect(readmeRepositoryBase("https://gitlab.com/acme/tool")).toBeNull()
    expect(readmeRepositoryBase("http://github.com/acme/tool")).toBeNull()
    expect(readmeRepositoryBase(undefined)).toBeNull()
    expect(readmeRepositoryBase({ url: "https://github.com/a/b", directory: "../x" })).toBeNull()
  })
})

describe("isRelativeReadmeTarget", () => {
  it.each([
    ["./docs/a.png", true],
    ["docs/a.png", true],
    ["../a.png", true],
    ["https://x.dev/a.png", false],
    ["mailto:a@b.c", false],
    ["#section", false],
    ["/abs/path", false],
    ["//cdn.example.com/a.png", false],
    ["", false],
  ])("%s → %s", (url, expected) => {
    expect(isRelativeReadmeTarget(url)).toBe(expected)
  })
})

describe("resolveReadmeImage / resolveReadmeLink", () => {
  const base = readmeRepositoryBase("https://github.com/acme/mono/tree/main/plugins/deep")

  it("maps relative images to raw files and links to file pages in the plugin folder", () => {
    expect(resolveReadmeImage("./docs/flow.png", base)).toBe(
      "https://raw.githubusercontent.com/acme/mono/main/plugins/deep/docs/flow.png"
    )
    expect(resolveReadmeLink("docs/guide.md#install", base)).toBe(
      "https://github.com/acme/mono/blob/main/plugins/deep/docs/guide.md#install"
    )
  })

  it("lets a target climb within the repository but never above it", () => {
    expect(resolveReadmeImage("../shared/logo.svg", base)).toBe(
      "https://raw.githubusercontent.com/acme/mono/main/plugins/shared/logo.svg"
    )
    expect(resolveReadmeImage("../../../../etc/passwd", base)).toBeNull()
  })

  it("leaves absolute targets alone and drops relative ones without a base", () => {
    expect(resolveReadmeImage("https://x.dev/a.png", null)).toBe("https://x.dev/a.png")
    expect(resolveReadmeLink("#top", null)).toBe("#top")
    expect(resolveReadmeImage("docs/a.png", null)).toBeNull()
    expect(resolveReadmeLink("docs/a.md", null)).toBeNull()
  })

  it("encodes path segments", () => {
    expect(resolveReadmeImage("docs/my shot.png", base)).toBe(
      "https://raw.githubusercontent.com/acme/mono/main/plugins/deep/docs/my%20shot.png"
    )
  })
})
