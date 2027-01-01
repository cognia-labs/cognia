import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import type { ChatSession } from "@cognia/agent-config-types"

const buildMultiChatShare = jest.fn()
const createFileShare = jest.fn()
/** Most tests read the props handed to the dialog; some drive the real one. */
let useRealDialog = false
let currentSourceKey: string | undefined
let currentSessions: unknown

jest.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations: () => (key: string, vars?: Record<string, unknown>) =>
    vars ? `${key}:${JSON.stringify(vars)}` : key,
}))

jest.mock("@/lib/share/chat-export", () => ({
  buildMultiChatShare: (...args: unknown[]) => buildMultiChatShare(...args),
}))
jest.mock("@/lib/filespace/share-files", () => ({
  ...jest.requireActual("@/lib/filespace/share-files"),
  createFileShare: (...args: unknown[]) => createFileShare(...args),
}))
jest.mock("@/lib/filespace/policy", () => {
  const actual = jest.requireActual("@/lib/filespace/policy")
  const policy = actual.DEFAULT_FILE_SHARING_POLICY
  return { ...actual, loadEffectiveFileSharingPolicy: async () => ({ policy, local: policy }) }
})
jest.mock("@/components/share/payload-view", () => ({
  PayloadView: ({ payload }: { payload: { data: string } }) => <div>{payload.data}</div>,
}))

jest.mock("@/components/share/share-link-dialog", () => {
  const actual = jest.requireActual<typeof import("./share-link-dialog")>("./share-link-dialog")
  return {
    ShareLinkDialog: (props: React.ComponentProps<typeof actual.ShareLinkDialog>) => {
      currentSourceKey = props.sourceKey
      currentSessions = props.sessions
      if (useRealDialog) return <actual.ShareLinkDialog {...props} />
      return props.open ? <div>{props.artifactSummary}</div> : null
    },
  }
})

import { MultiConversationShareDialog } from "./multi-conversation-share-dialog"

const sessions = [
  { id: "s-1", title: "Alpha" },
  { id: "s-2", title: "Bravo" },
] as ChatSession[]

beforeEach(() => {
  jest.clearAllMocks()
  useRealDialog = false
})

test("shows the selected conversation snapshot in the shared link form", () => {
  render(<MultiConversationShareDialog sessions={sessions} open onOpenChange={jest.fn()} />)

  expect(screen.getByText("Alpha")).toBeInTheDocument()
  expect(screen.getByText("Bravo")).toBeInTheDocument()
  expect(screen.getByLabelText('summary:{"count":2}')).toBeInTheDocument()
})

describe("what is previewed and what is published", () => {
  const build = (data: string, revalidate = jest.fn(async () => undefined)) => ({
    payload: { kind: "chat-animated", mime: "text/html", data, encoding: "utf8" },
    attachments: [],
    revalidate,
  })
  const preview = () => screen.getByRole("button", { name: "view.preview" })
  const create = () => screen.getByRole("button", { name: "createButton" })

  beforeEach(() => {
    useRealDialog = true
    createFileShare.mockResolvedValue({ code: "AbC", url: "https://share.test/v/AbC#k=K" })
  })

  test("publishes the build on screen, after asking again whether it may", async () => {
    const user = userEvent.setup()
    const shown = build("as previewed")
    buildMultiChatShare.mockResolvedValueOnce(shown)
    render(<MultiConversationShareDialog sessions={sessions} open onOpenChange={jest.fn()} />)

    await user.click(preview())
    expect(await screen.findByText("as previewed")).toBeInTheDocument()
    expect(buildMultiChatShare).toHaveBeenCalledWith(
      expect.objectContaining({ sessions, title: 'title:{"count":2}', lang: "en" })
    )
    await user.click(create())
    await waitFor(() => expect(createFileShare).toHaveBeenCalledTimes(1))
    expect(createFileShare.mock.calls[0][0].payload).toBe(shown.payload)
    expect(shown.revalidate).toHaveBeenCalledTimes(1)
    expect(buildMultiChatShare).toHaveBeenCalledTimes(1)
  })

  test("previews a conversation as it is now, not as it was built before", async () => {
    const user = userEvent.setup()
    buildMultiChatShare
      .mockResolvedValueOnce(build("before the edit"))
      .mockResolvedValueOnce(build("after the edit"))
    render(<MultiConversationShareDialog sessions={sessions} open onOpenChange={jest.fn()} />)

    await user.click(preview())
    await screen.findByText("before the edit")
    await user.click(screen.getByRole("button", { name: "view.previewClose" }))
    await user.click(preview())
    expect(await screen.findByText("after the edit")).toBeInTheDocument()
  })

  test("builds again after the preview was refused as stale", async () => {
    const user = userEvent.setup()
    const current = build("after the edit")
    buildMultiChatShare
      .mockResolvedValueOnce(build("before the edit"))
      .mockResolvedValueOnce(current)
    createFileShare.mockRejectedValueOnce(
      new Error("Personal share snapshot changed; rebuild before publishing")
    )
    render(<MultiConversationShareDialog sessions={sessions} open onOpenChange={jest.fn()} />)

    await user.click(preview())
    await screen.findByText("before the edit")
    await user.click(create())
    await waitFor(() => expect(screen.queryByText("before the edit")).not.toBeInTheDocument())

    await user.click(preview())
    expect(await screen.findByText("after the edit")).toBeInTheDocument()
    await user.click(create())
    await waitFor(() => expect(createFileShare).toHaveBeenCalledTimes(2))
    expect(createFileShare.mock.calls[1][0].payload).toBe(current.payload)
  })
})

test("updates sourceKey when selected sessions change so ShareLinkDialog invalidates stale preview", () => {
  const { rerender } = render(
    <MultiConversationShareDialog sessions={sessions} open onOpenChange={jest.fn()} />
  )
  const initialKey = currentSourceKey
  expect(initialKey).toBeTruthy()

  rerender(
    <MultiConversationShareDialog
      sessions={[...sessions, { id: "s-3", title: "Gamma" } as ChatSession]}
      open
      onOpenChange={jest.fn()}
    />
  )
  expect(currentSourceKey).not.toBe(initialKey)
  expect(currentSessions).toHaveLength(3)
})
