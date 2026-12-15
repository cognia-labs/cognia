import fixture from "@/crates/cognia-files/fixtures/sensitive-paths.json"
import { isSensitiveDirectory, isSensitiveFileName, isSensitivePath } from "./sensitive-paths"

describe("lib/files/sensitive-paths", () => {
  it.each(fixture.cases)("agrees with the shared conformance case $path", ({ path, sensitive }) => {
    expect(isSensitivePath(path)).toBe(sensitive)
  })

  it("matches ASCII case-insensitively and checks paired directories", () => {
    expect(isSensitiveFileName("ID_RSA")).toBe(true)
    expect(isSensitiveFileName(".Env.Local")).toBe(true)
    expect(isSensitiveFileName(".env.example")).toBe(false)
    expect(isSensitiveDirectory(".config", "gcloud")).toBe(true)
    expect(isSensitiveDirectory(undefined, "gcloud")).toBe(false)
  })
})
