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
  it("hands the view the org and workspace the link names, inside the wallpaper wrapper", () => {
    params = new URLSearchParams({ org: "org_a", id: "ws-1" })
    const { container } = render(<SharedWorkspacePage />)
    expect(screen.getByTestId("shared-workspace-view-stub")).toBeInTheDocument()
    expect(viewProps.at(-1)).toEqual({ orgId: "org_a", workspaceId: "ws-1" })
    expect(container.querySelector("[data-bg-target='chat']")?.className).toContain("h-full")
  })

  it("passes null for a parameter the link lacks", () => {
    params = new URLSearchParams()
    render(<SharedWorkspacePage />)
    expect(viewProps.at(-1)).toEqual({ orgId: null, workspaceId: null })
  })
})
