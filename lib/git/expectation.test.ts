import { expectedHead } from "./expectation"
import { EMPTY_STATUS } from "@cognia/plugin-contract/types/git/index"

describe("expectedHead", () => {
  it("names the branch and the commit that were on screen", () => {
    expect(expectedHead({ ...EMPTY_STATUS, branch: "main", headOid: "aaa" })).toEqual({
      branch: "main",
      head: "aaa",
    })
  })

  it("keeps a detached HEAD and a repository without commits as states to match", () => {
    expect(expectedHead({ ...EMPTY_STATUS, branch: null, headOid: "aaa" })).toEqual({
      branch: null,
      head: "aaa",
    })
    expect(expectedHead({ ...EMPTY_STATUS, branch: null, headOid: null })).toEqual({
      branch: null,
      head: null,
    })
  })

  it("expects nothing when the commit is not known", () => {
    expect(expectedHead(null)).toBeUndefined()
    expect(expectedHead({ ...EMPTY_STATUS, headOid: undefined })).toBeUndefined()
  })
})
