import { repoFolderName, repoLabel } from "./repo-label"

it("names a repository by its folder on either kind of host", () => {
  expect(repoFolderName("/home/me/app/")).toBe("app")
  expect(repoFolderName("C:\\work\\app")).toBe("app")
  expect(repoFolderName("/")).toBe("/")
})

it("adds the branch when one is checked out", () => {
  expect(repoLabel("/work/app", "main")).toBe("app (main)")
  expect(repoLabel("/work/app", null)).toBe("app")
})
