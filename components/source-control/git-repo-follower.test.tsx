const useGitRepoFollower = jest.fn()
const useGitAutoFetch = jest.fn()
jest.mock("@/hooks/git/use-git-repo-follower", () => ({
  useGitRepoFollower: () => useGitRepoFollower(),
}))
jest.mock("@/hooks/git/use-git-auto-fetch", () => ({ useGitAutoFetch: () => useGitAutoFetch() }))

import { render } from "@testing-library/react"

import { GitRepoFollower } from "./git-repo-follower"

// Both used to hang on the status bar's branch chip, and stopped with it.
test("runs the repository binding and the fetch timer, and draws nothing", () => {
  const { container } = render(<GitRepoFollower />)
  expect(useGitRepoFollower).toHaveBeenCalled()
  expect(useGitAutoFetch).toHaveBeenCalled()
  expect(container).toBeEmptyDOMElement()
})
