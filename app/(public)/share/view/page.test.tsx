import { render, waitFor } from "@testing-library/react"
import { createDefaultMetadata } from "next/dist/lib/metadata/default-metadata"
import ShareViewPage, { generateMetadata } from "./page"
import { defaultShareBaseUrl } from "@/lib/share/default-endpoint"
import { PUBLIC_SHARE_VIEW_SOURCE } from "@/components/share/share-view"

const mockShareView = jest.fn((_props: { source: unknown }) => null)
jest.mock("@/components/share/share-view", () => ({
  ...jest.requireActual("@/components/share/share-view"),
  ShareView: (props: { source: unknown }) => mockShareView(props),
}))

it("renders the public viewer: the build-time endpoint and no import", async () => {
  render(<ShareViewPage />)
  const parent = Promise.resolve({
    ...createDefaultMetadata(),
    other: { "cognia-build": "release" },
  })
  expect((await generateMetadata({}, parent)).other).toEqual({
    "cognia-build": "release",
    "cognia-share-api": defaultShareBaseUrl(),
  })
  expect(mockShareView).toHaveBeenCalledWith({})
  expect(PUBLIC_SHARE_VIEW_SOURCE.mode).toBe("public")
  await waitFor(async () => expect(await PUBLIC_SHARE_VIEW_SOURCE.resolveCanImport()).toBe(false))
})
