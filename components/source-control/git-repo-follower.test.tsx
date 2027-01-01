const useGitRepoFollower = jest.fn()
const useGitAutoFetch = jest.fn()
jest.mock("@/hooks/git/use-git-repo-follower", () => ({
  useGitRepoFollower: () => useGitRepoFollower(),
}))
jest.mock("@/hooks/git/use-git-auto-fetch", () => ({ useGitAutoFetch: () => useGitAutoFetch() }))

jest.mock("./handoff-receiver", () => ({
  HandoffReceiver: () => <i data-testid="handoff-receiver" />,
}))

import { render, screen } from "@testing-library/react"

import { GitRepoFollower } from "./git-repo-follower"

// Both used to hang on the status bar's branch chip, and stopped with it.
test("runs the repository binding, the fetch timer and the hand-off of other devices", () => {
  render(<GitRepoFollower />)
  expect(useGitRepoFollower).toHaveBeenCalled()
  expect(useGitAutoFetch).toHaveBeenCalled()
  expect(screen.getByTestId("handoff-receiver")).toBeInTheDocument()
})
