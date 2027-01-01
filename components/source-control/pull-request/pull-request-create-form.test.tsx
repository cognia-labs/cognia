const gitLog = jest.fn()
jest.mock("@/lib/git/commands", () => ({
  ...jest.requireActual("@/lib/git/commands"),
  gitLog: (...args: unknown[]) => gitLog(...args),
}))

import { act, fireEvent, render, screen } from "@testing-library/react"
import { useGitStore } from "@/stores/git/git-store"
import { PullRequestCreateForm } from "./pull-request-create-form"

const target = {
  remote: "origin",
  url: "",
  remoteId: "r",
  branch: "feature",
  sourceOid: "1234567890",
  targetRef: "refs/heads/feature",
  remoteOid: null as string | null,
}
const title = () => screen.getByLabelText("Title")
const description = () => screen.getByLabelText("Description")

async function show(onOpen = jest.fn(), over: Partial<typeof target> = {}) {
  render(
    <PullRequestCreateForm
      rootDir="/repo"
      proposal={{
        kind: "none",
        repository: "acme/app",
        baseBranch: "main",
        target: { ...target, ...over },
      }}
      onOpen={onOpen}
    />
  )
  await act(async () => {})
  return onOpen
}
const submit = () =>
  act(async () => void fireEvent.click(screen.getByTestId("pull-request-create-submit")))

beforeEach(() => {
  gitLog.mockReset().mockResolvedValue([{ summary: "Add it", body: "Because." }])
  useGitStore.setState({ commitDraft: {} })
})

it("starts from the last commit and says what it pushes", async () => {
  const onOpen = await show(jest.fn(async () => ({ outcome: "opened" })) as never)
  expect(gitLog).toHaveBeenCalledWith("/repo", 1, 0, "1234567890")
  expect(title()).toHaveValue("Add it")
  expect(screen.getByText("feature into main of acme/app")).toBeInTheDocument()
  expect(screen.getByText("Pushes 1234567 to origin first")).toBeInTheDocument()
  fireEvent.change(title(), { target: { value: "Add the thing" } })
  fireEvent.click(screen.getByRole("checkbox"))
  await submit()
  expect(onOpen).toHaveBeenCalledWith({
    target,
    title: "Add the thing",
    body: "Because.",
    draft: true,
  })
  expect(Object.values(useGitStore.getState().commitDraft).filter(Boolean)).toEqual([])
})

it("keeps what was typed, and lets it be emptied", async () => {
  await show()
  fireEvent.change(description(), { target: { value: "" } })
  // The commit's words do not come back into a field that was cleared.
  expect(description()).toHaveValue("")
  fireEvent.change(title(), { target: { value: "Mine" } })
  expect(Object.values(useGitStore.getState().commitDraft)).toContain("Mine")
})

it("says why it was not opened", async () => {
  const onOpen = jest.fn()
  onOpen.mockResolvedValueOnce({ outcome: "refused", reason: "no_credentials" })
  onOpen.mockRejectedValueOnce({ kind: "pushRejected", detail: "non-fast-forward" })
  await show(onOpen, { remoteOid: "1234567890" })
  expect(screen.getByText("1234567 is on origin")).toBeInTheDocument()
  await submit()
  expect(screen.getByRole("alert")).toHaveTextContent("Connect a GitHub account")
  await submit()
  expect(screen.getByRole("alert")).toHaveTextContent("non-fast-forward")
  expect(title()).toBeEnabled()
})
