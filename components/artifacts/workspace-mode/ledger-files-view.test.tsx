/** @jest-environment jsdom */

import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
}))

jest.mock("@/lib/task-workspace/client", () => ({
  downloadTaskResource: jest.fn(),
  listTaskResources: jest.fn(),
  readTaskResource: jest.fn(),
}))

jest.mock("@/components/file-viewer/file-preview-surface", () => ({
  FilePreviewSurface: ({
    request,
  }: {
    request: { relPath: string; providedText?: string; mimeType?: string }
  }) => (
    <pre aria-label="file-preview-surface" data-path={request.relPath} data-mime={request.mimeType}>
      {request.providedText}
    </pre>
  ),
}))

jest.mock("@/components/chat/markdown-renderer", () => ({
  MarkdownRenderer: ({ content }: { content: string }) => (
    <article aria-label="markdown-preview">{content}</article>
  ),
}))

import {
  downloadTaskResource,
  listTaskResources,
  readTaskResource,
} from "@/lib/task-workspace/client"
import type { ResourceChange, ResourceRead } from "@/lib/task-workspace/types"
import { selectOption } from "@/lib/testing/select-option"

import { ALL_LEDGER_FILTERS, LedgerFilesView, visibleLedgerResources } from "./ledger-files-view"

const listResourcesMock = jest.mocked(listTaskResources)
const readResourceMock = jest.mocked(readTaskResource)
const downloadResourceMock = jest.mocked(downloadTaskResource)

function makeResource(path: string, over: Partial<ResourceChange> = {}): ResourceChange {
  return {
    runId: "run-1",
    path,
    oldPath: null,
    kind: "modified",
    origin: "agent",
    agentId: "agent-1",
    mediaType: "text/plain",
    size: 120,
    hash: `hash:${path}`,
    beforeHash: "before",
    insertions: 5,
    deletions: 2,
    binary: false,
    resourceKind: "file",
    beforeMode: 0o644,
    afterMode: 0o644,
    sensitive: false,
    revision: 1,
    captureClass: "source",
    contentCaptured: true,
    ...over,
  }
}

function makeRead(content: string | null, over: Partial<ResourceRead> = {}): ResourceRead {
  return {
    content,
    encoding: "utf8",
    mediaType: "text/plain",
    size: content ? content.length : 0,
    hash: "h",
    truncated: false,
    nextOffset: null,
    sensitive: false,
    ...over,
  }
}

describe("visibleLedgerResources", () => {
  it("scopes by runIds, deduplicates by latest revision per (runId, path), filters, and sorts by path", () => {
    const items = [
      makeResource("z.ts", { runId: "r1", revision: 1, hash: "old" }),
      makeResource("z.ts", { runId: "r1", revision: 3, hash: "newest" }),
      makeResource("a.ts", { runId: "r1", origin: "user", kind: "created" }),
      makeResource("b.js", { runId: "r2", captureClass: "generated" }),
    ]

    const scoped = visibleLedgerResources(items, { runIds: ["r1"] }, ALL_LEDGER_FILTERS)
    expect(scoped.map((r) => [r.path, r.hash])).toEqual([
      ["a.ts", "hash:a.ts"],
      ["z.ts", "newest"],
    ])

    expect(
      visibleLedgerResources(
        items,
        {},
        { origin: "all", kind: "all", captureClass: "generated" }
      ).map((r) => r.path)
    ).toEqual(["b.js"])

    expect(
      visibleLedgerResources(
        items,
        {},
        { origin: "user", kind: "created", captureClass: "source" }
      ).map((r) => r.path)
    ).toEqual(["a.ts"])
  })
})

describe("LedgerFilesView", () => {
  let createObjectURLMock: jest.Mock
  let revokeObjectURLMock: jest.Mock
  let anchorClickSpy: jest.SpyInstance

  beforeEach(() => {
    jest.clearAllMocks()
    createObjectURLMock = jest.fn(() => "blob:ledger-resource")
    revokeObjectURLMock = jest.fn()
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: createObjectURLMock,
    })
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      value: revokeObjectURLMock,
    })
    anchorClickSpy = jest.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {})
    listResourcesMock.mockResolvedValue([])
    readResourceMock.mockResolvedValue(makeRead("file body"))
    downloadResourceMock.mockResolvedValue(new Blob(["bytes"]))
  })

  afterEach(() => {
    anchorClickSpy.mockRestore()
  })

  it("loads resources across tasks, filters them, and previews selected text files", async () => {
    const user = userEvent.setup()
    listResourcesMock.mockImplementation(async (taskId) =>
      taskId === "t1"
        ? [
            makeResource("src/index.ts", {
              runId: "r1",
              mediaType: "text/typescript",
              size: 256,
              insertions: 8,
              deletions: 1,
            }),
          ]
        : [
            makeResource("notes/guide.md", {
              runId: "r1",
              origin: "user",
              kind: "created",
              mediaType: "text/markdown",
            }),
            makeResource("dist/out.js", {
              runId: "r1",
              captureClass: "generated",
              contentCaptured: false,
            }),
          ]
    )
    readResourceMock.mockResolvedValueOnce(makeRead("export const ok = true\n"))

    render(<LedgerFilesView scope={{ taskIds: ["t1", "t2"], runIds: ["r1"] }} layout="desktop" />)

    await waitFor(() => expect(screen.getByText("src/index.ts")).toBeInTheDocument())
    expect(screen.getByText("selectResource")).toBeInTheDocument()

    // Select plain source file and inspect FilePreviewSurface + footer metadata.
    await user.click(screen.getByRole("button", { name: /src\/index\.ts/ }))
    await waitFor(() =>
      expect(screen.getByLabelText("file-preview-surface")).toHaveTextContent(
        "export const ok = true"
      )
    )
    expect(readResourceMock).toHaveBeenCalledWith("r1", "src/index.ts", {
      maxBytes: 1024 * 1024,
      allowSensitive: false,
    })
    expect(screen.getByText('bytes:{"count":256}')).toBeInTheDocument()
    expect(screen.getByText("+8 / -1")).toBeInTheDocument()

    // Filter by origin -> only user resource remains.
    await selectOption(screen.getByRole("combobox", { name: "originFilter" }), "user")
    expect(screen.getByText("notes/guide.md")).toBeInTheDocument()
    expect(screen.queryByText("src/index.ts")).toBeNull()

    // Filter by generated + user -> empty list.
    await selectOption(screen.getByRole("combobox", { name: "captureFilter" }), "generated")
    expect(screen.getByText("empty")).toBeInTheDocument()
  })

  it("supports switching between Source and Preview tabs for HTML (with sandbox toggle) and binary images", async () => {
    const user = userEvent.setup()
    listResourcesMock.mockResolvedValue([
      makeResource("page.html", { mediaType: "text/html" }),
      makeResource("chart.png", { mediaType: "image/png", binary: true }),
    ])
    readResourceMock.mockResolvedValue(makeRead("<h1>Hi</h1><script>evil()</script>"))
    downloadResourceMock.mockResolvedValue(new Blob(["png"]))

    render(<LedgerFilesView scope={{ taskIds: ["t1"] }} layout="desktop" />)
    await waitFor(() => expect(screen.getByText("page.html")).toBeInTheDocument())

    await user.click(screen.getByRole("button", { name: /page\.html/ }))
    await waitFor(() => expect(screen.getByLabelText("file-preview-surface")).toBeInTheDocument())

    await user.click(screen.getByRole("tab", { name: "preview" }))
    const frame = await screen.findByTitle("preview")
    expect(frame).toHaveAttribute("sandbox", "")

    const sandboxToggle = screen.getByRole("button", { name: "runSandboxed" })
    expect(sandboxToggle).toHaveAttribute("aria-pressed", "false")
    await user.click(sandboxToggle)
    expect(screen.getByRole("button", { name: "staticPreview" })).toHaveAttribute(
      "aria-pressed",
      "true"
    )
    expect(screen.getByTitle("preview")).toHaveAttribute("sandbox", "allow-scripts")

    // Switch to binary image while on Preview tab -> downloads blob and renders <img>.
    await user.click(screen.getByRole("button", { name: /chart\.png/ }))
    await waitFor(() =>
      expect(screen.getByRole("img", { name: "chart.png" })).toHaveAttribute(
        "src",
        "blob:ledger-resource"
      )
    )
    expect(downloadResourceMock).toHaveBeenCalledWith(
      "run-1",
      "chart.png",
      false,
      expect.any(AbortSignal)
    )

    // Switch back to Source tab on a binary file -> shows binarySource message.
    await user.click(screen.getByRole("tab", { name: "source" }))
    await waitFor(() => expect(screen.getByText("binarySource")).toBeInTheDocument())
  })

  it("handles deleted-no-source, generated metadata-only, sensitive one-time authorization, and download", async () => {
    const user = userEvent.setup()
    listResourcesMock.mockResolvedValue([
      makeResource("old.ts", { kind: "deleted", size: 0, insertions: null, deletions: null }),
      makeResource("dist/app.min.js", { captureClass: "generated", contentCaptured: false }),
      makeResource(".env.local", { sensitive: true, mediaType: "text/plain" }),
      makeResource("keep.txt", { mediaType: "text/plain" }),
    ])
    readResourceMock.mockImplementation(async (_runId, path) =>
      makeRead(path === ".env.local" ? "SECRET=1" : "plain text")
    )

    render(<LedgerFilesView scope={{ taskIds: ["t1"] }} layout="desktop" />)
    await waitFor(() => expect(screen.getByText("old.ts")).toBeInTheDocument())

    // Deleted file: shows deletedNoSource without reading text, and disables download.
    await user.click(screen.getByRole("button", { name: /old\.ts/ }))
    await waitFor(() => expect(screen.getByText("deletedNoSource")).toBeInTheDocument())
    expect(readResourceMock).not.toHaveBeenCalled()
    expect(screen.getByRole("button", { name: "download" })).toBeDisabled()

    // Generated file without captured content: shows generatedMetadataOnly and disables download.
    await user.click(screen.getByRole("button", { name: /dist\/app\.min\.js/ }))
    expect(screen.getByText("generatedMetadataOnly")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "download" })).toBeDisabled()

    // Sensitive file requires one-time confirmation before calling readTaskResource.
    await user.click(screen.getByRole("button", { name: /\.env\.local/ }))
    expect(screen.getByText("sensitiveDescription")).toBeInTheDocument()
    expect(readResourceMock).not.toHaveBeenCalled()

    await user.click(screen.getByRole("button", { name: "authorizeOnce" }))
    const dialog = await screen.findByRole("alertdialog")
    expect(dialog).toHaveTextContent("sensitiveConfirmTitle")
    expect(dialog).toHaveTextContent(".env.local")
    await user.click(within(dialog).getByRole("button", { name: "authorizeOnce" }))

    await waitFor(() =>
      expect(screen.getByLabelText("file-preview-surface")).toHaveTextContent("SECRET=1")
    )
    expect(readResourceMock).toHaveBeenCalledWith("run-1", ".env.local", {
      maxBytes: 1024 * 1024,
      allowSensitive: true,
    })

    // Download regular file triggers blob download and revokes URL.
    await user.click(screen.getByRole("button", { name: /keep\.txt/ }))
    await waitFor(() =>
      expect(screen.getByLabelText("file-preview-surface")).toHaveTextContent("plain text")
    )
    const downloadBtn = screen.getByRole("button", { name: "download" })
    expect(downloadBtn).toBeEnabled()
    await user.click(downloadBtn)

    await waitFor(() => expect(anchorClickSpy).toHaveBeenCalledTimes(1))
    expect(downloadResourceMock).toHaveBeenCalledWith("run-1", "keep.txt", false)
    expect(createObjectURLMock).toHaveBeenCalled()
    expect(revokeObjectURLMock).toHaveBeenCalledWith("blob:ledger-resource")
  })

  it("surfaces list and read errors cleanly", async () => {
    const user = userEvent.setup()
    listResourcesMock.mockResolvedValueOnce([makeResource("broken.ts")])
    readResourceMock.mockRejectedValueOnce(new Error("read failed"))

    const { rerender } = render(<LedgerFilesView scope={{ taskIds: ["t1"] }} layout="mobile" />)
    await waitFor(() => expect(screen.getByText("broken.ts")).toBeInTheDocument())

    await user.click(screen.getByRole("button", { name: /broken\.ts/ }))
    await waitFor(() => expect(screen.getByText("read failed")).toBeInTheDocument())

    listResourcesMock.mockRejectedValueOnce(new Error("list failed"))
    rerender(<LedgerFilesView scope={{ taskIds: ["t1"] }} layout="mobile" revision={1} />)
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("list failed"))
  })

  it("reads image/svg+xml as sanitised text, resets runSandboxed across files, and skips blob download for deleted media", async () => {
    const user = userEvent.setup()
    listResourcesMock.mockResolvedValueOnce([
      makeResource("diagram.svg", { mediaType: "image/svg+xml" }),
      makeResource("other.html", { mediaType: "text/html" }),
      makeResource("removed.png", { kind: "deleted", binary: true, mediaType: "image/png" }),
    ])
    readResourceMock.mockImplementation(async (_runId, relPath) => {
      if (relPath === "diagram.svg") {
        return makeRead("<svg><script>alert(1)</script><circle /></svg>", {
          mediaType: "image/svg+xml",
        })
      }
      return makeRead("<p>other</p><script>alert(2)</script>", { mediaType: "text/html" })
    })

    render(<LedgerFilesView scope={{ taskIds: ["t1"] }} layout="desktop" />)
    await waitFor(() => expect(screen.getByText("diagram.svg")).toBeInTheDocument())

    // SVG preview reads text (never blob download), renders sanitised iframe, and toggles sandboxed mode.
    await user.click(screen.getByRole("button", { name: /diagram\.svg/ }))
    await user.click(screen.getByRole("tab", { name: "preview" }))
    const svgFrame = await screen.findByTestId("ledger-preview-document")
    expect(downloadResourceMock).not.toHaveBeenCalled()
    expect(svgFrame).toHaveAttribute("sandbox", "")
    expect(svgFrame.getAttribute("srcdoc")).not.toContain("<script>")

    const sandboxBtn = screen.getByTestId("ledger-files-run-sandboxed")
    await user.click(sandboxBtn)
    expect(sandboxBtn).toHaveAttribute("aria-pressed", "true")
    expect(screen.getByTestId("ledger-preview-document")).toHaveAttribute(
      "sandbox",
      "allow-scripts"
    )

    // Switching to another runnable HTML document must reset runSandboxed back to false.
    await user.click(screen.getByRole("button", { name: /other\.html/ }))
    await waitFor(() =>
      expect(screen.getByTestId("ledger-preview-document").getAttribute("srcdoc")).toContain(
        "<p>other</p>"
      )
    )
    expect(screen.getByTestId("ledger-files-run-sandboxed")).toHaveAttribute(
      "aria-pressed",
      "false"
    )
    expect(screen.getByTestId("ledger-preview-document")).toHaveAttribute("sandbox", "")
    expect(screen.getByTestId("ledger-preview-document").getAttribute("srcdoc")).not.toContain(
      "<script>"
    )

    // Previewing a deleted binary image must not attempt to download its blob.
    await user.click(screen.getByRole("button", { name: /removed\.png/ }))
    expect(await screen.findByText("previewUnavailable")).toBeInTheDocument()
    expect(downloadResourceMock).not.toHaveBeenCalled()
  })

  it("stops the spinner on initial load failure and clears stale error after switching to a succeeding scope (Extra UI 1, F07)", async () => {
    const originA = { kind: "remote" as const, hostId: "host-a" }
    const originB = { kind: "remote" as const, hostId: "host-b" }
    listResourcesMock.mockRejectedValueOnce(new Error("host-a unreachable")).mockResolvedValueOnce([
      makeResource("ok.ts", {
        runId: "r2",
        kind: "created",
        mediaType: "text/typescript",
        size: 4,
        hash: "h2",
        beforeHash: null,
      }),
    ])

    const { rerender } = render(
      <LedgerFilesView scope={{ taskIds: ["t1"], origin: originA }} layout="desktop" />
    )
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("host-a unreachable"))
    expect(listResourcesMock).toHaveBeenCalledWith("t1", originA)
    expect(screen.queryByLabelText("loading")).not.toBeInTheDocument()

    rerender(<LedgerFilesView scope={{ taskIds: ["t2"], origin: originB }} layout="desktop" />)
    await waitFor(() => expect(screen.getByText("ok.ts")).toBeInTheDocument())
    expect(listResourcesMock).toHaveBeenLastCalledWith("t2", originB)
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })
})
