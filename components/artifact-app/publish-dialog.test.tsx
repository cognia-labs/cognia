/**
 * @jest-environment jsdom
 */
import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
}))
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))
jest.mock("@/components/artifacts/artifact-preview", () => ({
  ArtifactPreview: ({ storageSeed }: { storageSeed: unknown }) => (
    <div data-testid="trial-preview">{JSON.stringify(storageSeed)}</div>
  ),
}))
jest.mock("@/lib/artifacts/publications", () => ({
  ...jest.requireActual("@/lib/artifacts/publications"),
  readPublication: jest.fn(),
}))
jest.mock("@/lib/artifact-app/data", () => ({ readAppDataEntries: jest.fn() }))
jest.mock("@/lib/artifact-app/operations", () => ({
  ...jest.requireActual("@/lib/artifact-app/operations"),
  publishToApp: jest.fn(),
}))
const installRef: { current: unknown } = { current: undefined }
jest.mock("./use-artifact-app", () => ({
  ...jest.requireActual("./use-artifact-app"),
  useArtifactAppInstall: () => installRef.current,
}))
jest.mock("@/stores/artifact/artifact-store", () => ({
  useArtifactStore: (select: (state: unknown) => unknown) =>
    select({ artifacts: { a1: { id: "a1", type: "html", version: 4, content: "<p>4</p>" } } }),
}))
import { toast } from "sonner"
import { readPublication } from "@/lib/artifacts/publications"
import { readAppDataEntries } from "@/lib/artifact-app/data"
import { ArtifactAppError, publishToApp } from "@/lib/artifact-app/operations"
import { PublishDialog } from "./publish-dialog"

beforeEach(() => {
  installRef.current = {
    installId: "i1",
    artifactId: "a1",
    publicationId: "p1",
    displayName: "Todos",
  }
  ;(readPublication as jest.Mock).mockResolvedValue({ publicationId: "p1", sourceVersion: 3 })
  ;(publishToApp as jest.Mock).mockReset()
  ;(toast.error as jest.Mock).mockClear()
})

describe("<PublishDialog />", () => {
  it("publishes the version that was on screen", async () => {
    const user = userEvent.setup()
    const onClose = jest.fn()
    ;(publishToApp as jest.Mock).mockResolvedValue({})
    render(<PublishDialog artifactId="a1" onClose={onClose} />)
    expect(await screen.findByText('published:{"version":3}')).toBeInTheDocument()
    expect(screen.getByText('source:{"version":4}')).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "confirm" }))
    await waitFor(() => expect(onClose).toHaveBeenCalled())
    expect(publishToApp).toHaveBeenCalledWith({ artifactId: "a1", expectedSourceVersion: 4 }, {})
    expect(toast.success).toHaveBeenCalledWith('success:{"name":"Todos"}')
  })

  it("has nothing to publish when the app already runs this version", async () => {
    ;(readPublication as jest.Mock).mockResolvedValue({ publicationId: "p1", sourceVersion: 4 })
    render(<PublishDialog artifactId="a1" onClose={jest.fn()} />)
    expect(await screen.findByText("upToDate")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "confirm" })).toBeDisabled()
  })

  it("runs a trial on a copy of the app's data", async () => {
    const user = userEvent.setup()
    ;(readAppDataEntries as jest.Mock).mockResolvedValue([["todos", ["a"]]])
    render(<PublishDialog artifactId="a1" onClose={jest.fn()} />)
    await user.click(screen.getByRole("button", { name: "trial" }))
    expect(await screen.findByTestId("trial-preview")).toHaveTextContent('[["todos",["a"]]]')
    await user.click(screen.getByRole("button", { name: "hideTrial" }))
    expect(screen.queryByTestId("trial-preview")).toBeNull()
  })

  it("says why a publish was refused and stays open", async () => {
    const user = userEvent.setup()
    const onClose = jest.fn()
    ;(publishToApp as jest.Mock).mockRejectedValue(new ArtifactAppError("busy"))
    render(<PublishDialog artifactId="a1" onClose={onClose} />)
    await screen.findByText('published:{"version":3}')
    await user.click(screen.getByRole("button", { name: "confirm" }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("errors.busy"))
    expect(onClose).not.toHaveBeenCalled()
  })

  it("says the app is gone when it is no longer installed", () => {
    installRef.current = undefined
    render(<PublishDialog artifactId="a1" onClose={jest.fn()} />)
    expect(screen.getByText("errors.not_installed")).toBeInTheDocument()
  })

  it("stays closed without an artifact", () => {
    render(<PublishDialog artifactId={null} onClose={jest.fn()} />)
    expect(screen.queryByTestId("artifact-app-publish-dialog")).toBeNull()
  })
})
