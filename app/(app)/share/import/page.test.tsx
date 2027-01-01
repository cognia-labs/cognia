import { render } from "@testing-library/react"
import ShareImportPage from "./page"
import type { ShareViewSource } from "@/components/share/share-view"
import { resolveShareEndpoint } from "@/lib/share/config"
import { resolveShareViewerRunsInApp } from "@/lib/share/viewer-context"

jest.mock("@/lib/share/config", () => ({ resolveShareEndpoint: jest.fn() }))
jest.mock("@/lib/share/default-endpoint", () => ({
  defaultShareBaseUrl: () => "https://share.cognia.cn",
}))
jest.mock("@/lib/share/viewer-context", () => ({
  ...jest.requireActual("@/lib/share/viewer-context"),
  resolveShareViewerRunsInApp: jest.fn(),
}))
const mockShareView = jest.fn((_props: { source: ShareViewSource }) => null)
jest.mock("@/components/share/share-view", () => ({
  ShareView: (props: { source: ShareViewSource }) => mockShareView(props),
}))

it("renders the app copy: the account's endpoint and the in-app import verdict", async () => {
  jest.mocked(resolveShareEndpoint).mockResolvedValue({
    baseUrl: "https://share.self-hosted",
    uploadSecret: "",
  })
  jest.mocked(resolveShareViewerRunsInApp).mockResolvedValue(true)
  render(<ShareImportPage />)
  const { source } = mockShareView.mock.calls[0][0]
  expect(source.mode).toBe("app")
  await expect(source.readBaseUrl()).resolves.toBe("https://share.self-hosted")
  await expect(source.resolveCanImport()).resolves.toBe(true)
})

it("reads a share the Android app opened through App Links from the build's share host", async () => {
  jest.mocked(resolveShareEndpoint).mockResolvedValue({
    baseUrl: "https://share.self-hosted",
    uploadSecret: "",
  })
  window.history.replaceState(null, "", "/share/import?c=AbCdEfGhIjKl&source=app-link#k=key")
  try {
    mockShareView.mockClear()
    render(<ShareImportPage />)
    const { source } = mockShareView.mock.calls[0][0]
    await expect(source.readBaseUrl()).resolves.toBe("https://share.cognia.cn")
    window.history.replaceState(null, "", "/share/import?c=AbCdEfGhIjKl#k=key")
    await expect(source.readBaseUrl()).resolves.toBe("https://share.self-hosted")
  } finally {
    window.history.replaceState(null, "", "/")
  }
})

it("keeps public handoffs on the build-time endpoint and never accepts a supplied endpoint", async () => {
  jest
    .mocked(resolveShareEndpoint)
    .mockResolvedValue({ baseUrl: "https://account.example", uploadSecret: "" })
  mockShareView.mockClear()
  render(<ShareImportPage />)
  const { source } = mockShareView.mock.calls[0][0]
  try {
    window.history.replaceState(null, "", "/share/import?c=abc&source=public#k=key")
    await expect(source.readBaseUrl()).resolves.toBe("https://share.cognia.cn")
    window.history.replaceState(null, "", "/share/import?c=abc&source=https://other.example#k=key")
    await expect(source.readBaseUrl()).resolves.toBe("https://account.example")
  } finally {
    window.history.replaceState(null, "", "/")
  }
})
