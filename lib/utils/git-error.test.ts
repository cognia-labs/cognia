import { gitErrorDetail } from "./git-error"

describe("gitErrorDetail", () => {
  it("prefers GitError detail, then kind, then Error.message / String(err)", () => {
    expect(gitErrorDetail({ kind: "not_a_repo", detail: "no .git directory" })).toBe(
      "no .git directory"
    )
    expect(gitErrorDetail({ kind: "conflict" })).toBe("conflict")
    expect(gitErrorDetail(new Error("plain error"))).toBe("plain error")
    expect(gitErrorDetail("raw string")).toBe("raw string")
  })
})
