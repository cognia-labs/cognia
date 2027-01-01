jest.mock("@/components/chat/markdown-renderer", () => ({
  MarkdownRenderer: ({ content }: { content: string }) => <p>{content}</p>,
}))

import { act, fireEvent, render, screen, within } from "@testing-library/react"
import { useGitStore } from "@/stores/git/git-store"
import type { PullRequestThread } from "@/lib/github/branch-pull-request"
import { PullRequestThreads } from "./pull-request-threads"
import { aPullRequest, aThread } from "./test-fixtures"

function show(threads: PullRequestThread[], { ok = true, writing = null as string | null } = {}) {
  const run = jest.fn(async () => ok)
  render(<PullRequestThreads pullRequest={aPullRequest({ threads })} writing={writing} run={run} />)
  return run
}
const reply = () => screen.getByRole("textbox", { name: "Reply to the discussion in src/app.ts" })

beforeEach(() => useGitStore.setState({ commitDraft: {} }))

it("shows an open discussion with the code it is about", () => {
  show([aThread({ outdated: true, omittedComments: 2 })])
  const card = screen.getByTestId("pull-request-thread-T1")
  expect(card).toHaveTextContent("src/app.ts:7· Changed since")
  expect(card.querySelector("pre")).toHaveTextContent("one-two+three")
  expect(card).toHaveTextContent("Why this?")
  expect(within(card).getByRole("link", { name: "2 earlier comments on GitHub" })).toHaveAttribute(
    "href",
    "https://github.com/acme/app/pull/12#C1"
  )
})

it("sends a reply, and keeps the words when it was not sent", async () => {
  const run = show([aThread()], { ok: false })
  expect(screen.queryByRole("button", { name: "Reply" })).toBeNull()
  fireEvent.change(reply(), { target: { value: " Because. " } })
  await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Reply" })))
  expect(run).toHaveBeenCalledWith("reply:T1", { kind: "reply", threadId: "T1", body: "Because." })
  expect(reply()).toHaveValue(" Because. ")
  run.mockResolvedValue(true)
  await act(async () => void fireEvent.keyDown(reply(), { key: "Enter", metaKey: true }))
  expect(reply()).toHaveValue("")
})

it("resolves, and folds the resolved ones away until asked", async () => {
  const run = show([aThread(), aThread({ id: "T2", resolved: true })])
  fireEvent.click(screen.getByTestId("pull-request-resolve-T1"))
  expect(run).toHaveBeenCalledWith("resolve:T1", {
    kind: "resolve",
    threadId: "T1",
    resolved: true,
  })
  expect(screen.queryByTestId("pull-request-thread-T2")).toBeNull()
  fireEvent.click(screen.getByTestId("pull-request-threads-resolved"))
  fireEvent.click(screen.getByTestId("pull-request-resolve-T2"))
  expect(run).toHaveBeenLastCalledWith("resolve:T2", {
    kind: "resolve",
    threadId: "T2",
    resolved: false,
  })
})

it("offers only what GitHub allows here, and one write at a time", () => {
  show([aThread({ canReply: false, canResolve: false }), aThread({ id: "T2" })], {
    writing: "resolve:T2",
  })
  expect(screen.queryByTestId("pull-request-resolve-T1")).toBeNull()
  expect(within(screen.getByTestId("pull-request-thread-T1")).queryByRole("textbox")).toBeNull()
  expect(screen.getByTestId("pull-request-resolve-T2")).toBeDisabled()
})
