import { render, waitFor } from "@testing-library/react"
import ShareViewPage from "./page"
import { PUBLIC_SHARE_VIEW_SOURCE } from "@/components/share/share-view"

const mockShareView = jest.fn((_props: { source: unknown }) => null)
jest.mock("@/components/share/share-view", () => ({
  ...jest.requireActual("@/components/share/share-view"),
  ShareView: (props: { source: unknown }) => mockShareView(props),
}))

it("renders the public viewer: the build-time endpoint and no import", async () => {
  render(<ShareViewPage />)
  expect(mockShareView).toHaveBeenCalledWith({ source: PUBLIC_SHARE_VIEW_SOURCE })
  expect(PUBLIC_SHARE_VIEW_SOURCE.mode).toBe("public")
  await waitFor(async () => expect(await PUBLIC_SHARE_VIEW_SOURCE.resolveCanImport()).toBe(false))
})
