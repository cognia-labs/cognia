import { render, waitFor } from "@testing-library/react"
import { toast } from "sonner"
import { useMessagePermalink } from "@/hooks/chat/use-message-permalink"
import { useSessionLink } from "@/hooks/chat/use-session-link"
import { stashPendingExternalDecisionLink } from "@/lib/ai/agent/external/runtimes/remote/remote-run-client"
import { MessagePermalinkConsumer, SessionLinkConsumer } from "./page.session-links"

const mockReplace = jest.fn()
jest.mock("next/navigation", () => ({
  useRouter: () => ({ replace: mockReplace }),
  usePathname: () => "/",
  useSearchParams: () => new URLSearchParams("session=s1&decision=d1&run=r1&tab=notes"),
}))
jest.mock("next-intl", () => ({
  useTranslations: (scope: string) => (key: string) => `${scope}.${key}`,
}))
jest.mock("sonner", () => ({ toast: { error: jest.fn() } }))
jest.mock("@/components/shell/use-shell-nav", () => ({ useShellNav: () => ({}) }))
jest.mock("@/hooks/chat/use-session-link", () => ({ useSessionLink: jest.fn() }))
jest.mock("@/hooks/chat/use-message-permalink", () => ({ useMessagePermalink: jest.fn() }))
jest.mock("@/lib/ai/agent/external/runtimes/remote/remote-run-client", () => ({
  stashPendingExternalDecisionLink: jest.fn(),
}))

it("hands off a remote decision and preserves unrelated query parameters", async () => {
  render(<SessionLinkConsumer />)
  const [link] = jest.mocked(useSessionLink).mock.calls.at(-1)!
  link.onConsumed()
  expect(mockReplace).toHaveBeenCalledWith("/?tab=notes", { scroll: false })
  await waitFor(() =>
    expect(stashPendingExternalDecisionLink).toHaveBeenCalledWith("s1", {
      decisionId: "d1",
      runId: "r1",
    })
  )
  link.onFilesUnresolved?.("offline")
  expect(toast.error).toHaveBeenCalledWith("filespace.toast.openFailed.offline")
})

it("keeps feedback for an unavailable message", () => {
  render(<MessagePermalinkConsumer />)
  const [link] = jest.mocked(useMessagePermalink).mock.calls.at(-1)!
  link.onUnresolved?.()
  expect(toast.error).toHaveBeenCalledWith("chat.jump.notFound")
})
