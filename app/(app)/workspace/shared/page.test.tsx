/**
 * @jest-environment jsdom
 */

const viewProps: Array<{ orgId: string | null; workspaceId: string | null }> = []
jest.mock("@/components/workspace/shared-workspace-view", () => ({
  SharedWorkspaceView: (props: { orgId: string | null; workspaceId: string | null }) => {
    viewProps.push(props)
    return <div data-testid="shared-workspace-view-stub" />
  },
}))

let params = new URLSearchParams()
jest.mock("next/navigation", () => ({
  useSearchParams: () => params,
}))

import { render, screen } from "@testing-library/react"
import SharedWorkspacePage from "./page"

beforeEach(() => {
  viewProps.length = 0
})

describe("SharedWorkspacePage (F30)", () => {
  it("forwards renewal changes when another notification opens on this page", () => {
    params = new URLSearchParams({ org: "org_a", id: "ws-1", renew: "usr_a", end: "900" })
    const { rerender } = render(<SharedWorkspacePage />)
    expect(viewProps.at(-1)).toMatchObject({ renewal: { userId: "usr_a", end: 900 } })
    params.set("renew", "usr_b")
    rerender(<SharedWorkspacePage />)
    expect(viewProps.at(-1)).toMatchObject({ renewal: { userId: "usr_b", end: 900 } })
  })
  it("hands the view the org and workspace the link names, inside the wallpaper wrapper", () => {
    params = new URLSearchParams({ org: "org_a", id: "ws-1" })
    const { container } = render(<SharedWorkspacePage />)
    expect(screen.getByTestId("shared-workspace-view-stub")).toBeInTheDocument()
    expect(viewProps.at(-1)).toEqual({
      orgId: "org_a",
      workspaceId: "ws-1",
      reviewing: false,
      ownRequests: false,
    })
    expect(container.querySelector("[data-bg-target='chat']")?.className).toContain("h-full")
  })

  it("passes null for a parameter the link lacks", () => {
    params = new URLSearchParams()
    render(<SharedWorkspacePage />)
    expect(viewProps.at(-1)).toEqual({
      orgId: null,
      workspaceId: null,
      reviewing: false,
      ownRequests: false,
    })
  })

  it("comes to decide a request, or to see one's own (G01)", () => {
    params = new URLSearchParams({ org: "org_a", id: "ws-1", review: "access" })
    const { rerender } = render(<SharedWorkspacePage />)
    expect(viewProps.at(-1)).toMatchObject({ reviewing: true, ownRequests: false })
    params = new URLSearchParams({ org: "org_a", requests: "mine" })
    rerender(<SharedWorkspacePage />)
    expect(viewProps.at(-1)).toMatchObject({ workspaceId: null, ownRequests: true })
  })
})
