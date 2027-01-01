import { act, render, renderHook, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { useState } from "react"

jest.mock("@/lib/share/session-links", () => ({
  listLiveShareLinksForSessions: jest.fn(),
  revokeShareLinks: jest.fn(),
}))
jest.mock("@/lib/db/sessions", () => ({ getSessionsByIds: jest.fn() }))
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))
jest.mock("@/hooks/data", () => {
  const react = jest.requireActual<typeof import("react")>("react")
  return {
    // Resolves the async query the way the live query would, one tick later.
    useClientLiveQuery: <T,>(query: () => Promise<T>, deps: unknown[], initial: T): T => {
      const [value, setValue] = react.useState<T>(initial)
      react.useEffect(() => {
        let alive = true
        void query().then((next) => {
          if (alive) setValue(next)
        })
        return () => {
          alive = false
        }
      }, deps)
      return value
    },
  }
})

import { getSessionsByIds } from "@/lib/db/sessions"
import type { SharedLinkSummary } from "@/lib/db/shared-links"
import { listLiveShareLinksForSessions, revokeShareLinks } from "@/lib/share/session-links"
import { toast } from "sonner"

import { RevokeShareLinksOption, useRevokeShareLinksAfterDelete } from "./revoke-share-links-option"

const listMock = jest.mocked(listLiveShareLinksForSessions)
const revokeMock = jest.mocked(revokeShareLinks)

function link(id: string, partial: Partial<SharedLinkSummary> = {}): SharedLinkSummary {
  return {
    id,
    code: id,
    kind: "chat-md",
    title: "Link " + id,
    publicUrl: "https://share.example/share/view?c=" + id,
    createdAt: 1,
    burnAfterRead: false,
    hasPassphrase: false,
    revoked: false,
    ...partial,
  }
}

function Harness({ sessionIds }: { sessionIds: string[] }) {
  const [selected, setSelected] = useState<string[]>([])
  return (
    <>
      <RevokeShareLinksOption
        sessionIds={sessionIds}
        selected={selected}
        onSelectedChange={setSelected}
      />
      <output data-testid="state">{selected.join(",")}</output>
    </>
  )
}

beforeEach(() => {
  jest.clearAllMocks()
  jest
    .mocked(getSessionsByIds)
    .mockImplementation(
      async (ids) =>
        ids
          .filter((id) => id !== "gone")
          .map((id) => ({ id, title: id === "blank" ? "" : "Title " + id })) as never
    )
})

describe("RevokeShareLinksOption", () => {
  it("names what else a combined link holds and picks each one on its own (S10)", async () => {
    const user = userEvent.setup()
    listMock.mockResolvedValue([
      link("own", { sessionId: "s1" }),
      link("batch", { title: "Sprint", sessionIds: ["s1", "s2", "blank"] }),
      link("more", { title: undefined, sessionIds: ["s1", "gone"] }),
    ])
    render(<Harness sessionIds={["s1"]} />)
    const own = await screen.findByRole("checkbox", { name: /Also revoke 1 share link/ })
    const batch = screen.getByRole("checkbox", {
      name: /Sprint.*Also holds: Title s2, Untitled conversation$/,
    })
    const more = screen.getByRole("checkbox", {
      name: /Conversation \(Markdown\).*Also holds: 1 conversations? deleted earlier/,
    })
    for (const box of [own, batch, more]) expect(box).not.toBeChecked()

    // The plain option never takes a combined link along.
    await user.click(own)
    expect(screen.getByTestId("state")).toHaveTextContent(/^own$/)
    await user.click(batch)
    expect(screen.getByTestId("state")).toHaveTextContent(/^own,batch$/)
    await user.click(own)
    expect(screen.getByTestId("state")).toHaveTextContent(/^batch$/)
    expect(more).not.toBeChecked()
  })

  it("treats a combined link as its own once every conversation in it is deleted", async () => {
    const user = userEvent.setup()
    listMock.mockResolvedValue([
      link("A", { sessionId: "s1" }),
      link("B", { sessionIds: ["s1", "s2"] }),
    ])
    render(<Harness sessionIds={["s1", "s2"]} />)
    const option = await screen.findByRole("checkbox", { name: /Also revoke 2 share links/ })
    expect(listMock).toHaveBeenCalledWith(["s1", "s2"])
    expect(screen.getAllByRole("checkbox")).toHaveLength(1)
    await user.click(option)
    expect(screen.getByTestId("state")).toHaveTextContent(/^A,B$/)
  })

  it("is not shown when nothing was shared", async () => {
    listMock.mockResolvedValue([])
    render(<Harness sessionIds={["s1"]} />)
    await waitFor(() => expect(listMock).toHaveBeenCalled())
    expect(screen.queryByTestId("revoke-share-links-option")).toBeNull()
  })
})

describe("useRevokeShareLinksAfterDelete", () => {
  const flush = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)))
  const settled = (revoked: boolean, ...ids: string[]) =>
    ids.map((id) => ({ link: link(id), revoked }))

  it("names each link it revoked and each it could not, and retries only those (S10)", async () => {
    revokeMock.mockResolvedValueOnce([...settled(true, "A"), ...settled(false, "B", "C")])
    revokeMock.mockResolvedValueOnce(settled(true, "B", "C"))
    const { result } = renderHook(() => useRevokeShareLinksAfterDelete())
    result.current(["A", "B", "C"])
    await flush()
    expect(revokeMock).toHaveBeenCalledWith(["A", "B", "C"])
    expect(toast.success).toHaveBeenCalledWith(expect.stringMatching(/^Revoked 1 /), {
      description: "Link A",
    })
    expect(toast.error).toHaveBeenCalledWith(
      "2 share links could not be revoked and may still work. Retry here or in My shares.",
      {
        description: "Link B, Link C",
        action: { label: "Retry", onClick: expect.any(Function) },
      }
    )

    const { action } = jest.mocked(toast.error).mock.calls[0]![1] as unknown as {
      action: { onClick: () => void }
    }
    action.onClick()
    await flush()
    expect(revokeMock).toHaveBeenLastCalledWith(["B", "C"])
    expect(toast.success).toHaveBeenLastCalledWith("Revoked 2 share links.", {
      description: "Link B, Link C",
    })
    expect(toast.error).toHaveBeenCalledTimes(1)
  })

  it("counts the links a long answer does not name", async () => {
    revokeMock.mockResolvedValue(settled(true, "1", "2", "3", "4", "5", "6", "7"))
    const { result } = renderHook(() => useRevokeShareLinksAfterDelete())
    result.current(["1"])
    await flush()
    expect(toast.success).toHaveBeenCalledWith("Revoked 7 share links.", {
      description: "Link 1, Link 2, Link 3, Link 4, Link 5, 2 more",
    })
  })

  it("says so when the links could not even be queued", async () => {
    revokeMock.mockRejectedValue(new Error("idb closed"))
    const { result } = renderHook(() => useRevokeShareLinksAfterDelete())
    result.current(["A"])
    await flush()
    expect(toast.error).toHaveBeenCalledWith(
      "The share links could not be revoked. Finish in My shares."
    )
  })

  it("stays quiet when there was nothing to revoke", async () => {
    revokeMock.mockResolvedValue([])
    const { result } = renderHook(() => useRevokeShareLinksAfterDelete())
    result.current(["A"])
    await flush()
    expect(toast.success).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
  })
})
