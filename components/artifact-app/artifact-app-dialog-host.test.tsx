/**
 * @jest-environment jsdom
 */
import { act, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
}))
jest.mock("@/lib/modules/ports", () => ({ loadPort: jest.fn(async () => null) }))
jest.mock("@/lib/platform/window-role", () => ({ getWindowRole: jest.fn(() => "main") }))
const mockPublishRender = jest.fn()
jest.mock("./publish-dialog", () => ({
  PublishDialog: ({ artifactId, onClose }: { artifactId: string | null; onClose: () => void }) => {
    mockPublishRender(artifactId)
    return artifactId ? (
      <button type="button" onClick={onClose}>
        {`publish ${artifactId}`}
      </button>
    ) : null
  },
}))
import { loadPort } from "@/lib/modules/ports"
import { getWindowRole } from "@/lib/platform/window-role"
import {
  askAgentDeletion,
  readPublishRequest,
  requestPublishDialog,
  resetArtifactAppRequestsForTests,
} from "@/lib/artifact-app/requests"
import ArtifactAppDialogHost from "./artifact-app-dialog-host"

beforeEach(() => resetArtifactAppRequestsForTests())

describe("<ArtifactAppDialogHost />", () => {
  it("loads the port at boot and lets the agent's question wait for the person", async () => {
    const user = userEvent.setup()
    render(<ArtifactAppDialogHost />)
    expect(loadPort).toHaveBeenCalledWith("artifact-installs")
    expect(mockPublishRender).not.toHaveBeenCalled()
    let answer!: Promise<string>
    act(() => {
      answer = askAgentDeletion("a1", "Todos")
    })
    expect(await screen.findByTestId("artifact-app-agent-deletion")).toHaveTextContent(
      'description:{"name":"Todos"}'
    )
    await user.click(screen.getByRole("button", { name: "uninstall" }))
    await expect(answer).resolves.toBe("uninstall")
  })

  it("keeps the app when the person backs out", async () => {
    const user = userEvent.setup()
    render(<ArtifactAppDialogHost />)
    let answer!: Promise<string>
    act(() => {
      answer = askAgentDeletion("a1", "Todos")
    })
    await user.click(await screen.findByRole("button", { name: "keep" }))
    await expect(answer).resolves.toBe("keep")
  })

  it("opens the publish dialog a port caller asked for, and clears it on close", async () => {
    const user = userEvent.setup()
    render(<ArtifactAppDialogHost />)
    act(() => requestPublishDialog("a7"))
    act(() => requestPublishDialog("a8"))
    await user.click(await screen.findByRole("button", { name: "publish a8" }))
    expect(readPublishRequest()).toBeNull()
    act(() => requestPublishDialog("a7"))
    await user.click(await screen.findByRole("button", { name: "publish a7" }))
    expect(readPublishRequest()).toBeNull()
  })

  it("answers nothing outside the main window", async () => {
    ;(getWindowRole as jest.Mock).mockReturnValueOnce("pet")
    render(<ArtifactAppDialogHost />)
    await expect(askAgentDeletion("a1", "Todos")).resolves.toBe("keep")
  })

  it("keeps every waiting app when it unmounts", async () => {
    const { unmount } = render(<ArtifactAppDialogHost />)
    let answer!: Promise<string>
    act(() => {
      answer = askAgentDeletion("a1", "Todos")
    })
    unmount()
    await expect(answer).resolves.toBe("keep")
  })
})
