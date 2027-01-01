import { act, renderHook } from "@testing-library/react"
import { usePullRequestDraft } from "./use-pull-request-draft"

it("keeps the words of each part after the tab was left", () => {
  const first = renderHook(() => usePullRequestDraft("PR_1", "review"))
  act(() => first.result.current[1]("Not yet"))
  first.unmount()
  const text = (subject: string, part: string) =>
    renderHook(() => usePullRequestDraft(subject, part)).result.current[0]
  expect(text("PR_1", "review")).toBe("Not yet")
  expect(text("PR_1", "thread:T1")).toBe("")
  expect(text("PR_2", "review")).toBe("")
})
