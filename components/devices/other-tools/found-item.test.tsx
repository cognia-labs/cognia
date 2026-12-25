import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

const mockCopy = jest.fn(async (_text: string) => true)
jest.mock("@/hooks/ui/use-copy", () => ({ useCopy: () => ({ copy: mockCopy }) }))

import type { FoundFolder, FoundHost, FoundItem, FoundService } from "@/lib/devices/discovery-view"

import { httpRecords, httpSource, programRecords, programSource } from "./fixtures"
import { FoundItemRow } from "./found-item"

const folder: FoundFolder = {
  kind: "folder",
  key: "f",
  name: "payments-retry",
  path: "/work/payments-retry",
  place: "this-host",
  branch: "fix/retry-window",
  inUse: false,
  origins: [
    {
      source: programSource,
      read: programSource.reads[0],
      record: programRecords[0],
      actions: programSource.actions,
    },
  ],
}
const service: FoundService = {
  kind: "service",
  key: "s",
  name: "Ollama",
  models: ["qwen3:8b", "/models/llama-3.gguf"],
  address: "http://127.0.0.1:11434",
  inUse: false,
  origins: [{ source: httpSource, read: httpSource.reads[0], record: httpRecords[0], actions: [] }],
}
const host: FoundHost = {
  kind: "host",
  key: "h",
  name: "Build",
  sshAlias: "build-mac",
  inUse: false,
  origins: folder.origins.map((origin) => ({ ...origin, actions: [] })),
}
const steps = { onOpen: jest.fn(), onAddModels: jest.fn(), onAction: jest.fn() }
const show = (item: FoundItem, change: object = {}) =>
  render(
    <ul>
      <FoundItemRow item={item} usable sshHere busy={false} {...steps} {...change} />
    </ul>
  )
const more = (name: string) =>
  userEvent.click(screen.getByRole("button", { name: `More for ${name}` }))

beforeEach(() => jest.clearAllMocks())

it("opens a folder of this Host, and only names one of another", async () => {
  const { unmount } = show(folder)
  expect(screen.getByText("fix/retry-window")).toBeInTheDocument()
  expect(screen.getByText("Orca")).toBeInTheDocument()
  await userEvent.click(screen.getByRole("button", { name: "Open" }))
  expect(steps.onOpen).toHaveBeenCalledWith(folder)
  unmount()
  const far = show({ ...folder, place: "another-host" })
  expect(screen.getByText("on another machine")).toBeInTheDocument()
  expect(screen.queryByRole("button", { name: "Open" })).not.toBeInTheDocument()
  far.unmount()
  // Cognia works on another Host: the folder would be opened there.
  show(folder, { usable: false })
  expect(screen.queryByRole("button", { name: "Open" })).not.toBeInTheDocument()
})

it("keeps what the plugin offers behind the menu, with its name", async () => {
  show(folder)
  await more("payments-retry")
  await userEvent.click(screen.getByRole("menuitem", { name: "Copy path" }))
  expect(mockCopy).toHaveBeenCalledWith("/work/payments-retry")
  await more("payments-retry")
  await userEvent.click(screen.getByRole("menuitem", { name: "Archive · Orca" }))
  expect(steps.onAction).toHaveBeenCalledWith(folder.origins[0], programSource.actions[0])
})

it("adds a model service, and leads to the settings when it is in use", async () => {
  const { unmount } = show(service)
  expect(screen.getByText("2 models")).toBeInTheDocument()
  expect(screen.getByText("127.0.0.1:11434")).toBeInTheDocument()
  await userEvent.click(screen.getByRole("button", { name: "Add as model source" }))
  expect(steps.onAddModels).toHaveBeenCalledWith(service)
  await more("Ollama")
  // A server may name a model by the path of its file.
  expect(screen.getByText("llama-3.gguf")).toBeInTheDocument()
  unmount()
  const used = show({ ...service, inUse: true })
  expect(screen.getByRole("link", { name: "Model settings" })).toHaveAttribute(
    "href",
    expect.stringContaining("ai-connections")
  )
  used.unmount()
  show({ ...service, address: undefined })
  expect(screen.queryByRole("button", { name: "Add as model source" })).not.toBeInTheDocument()
})

it("leads to the SSH setup only where the name means this desktop's hosts", () => {
  const { unmount } = show(host)
  expect(screen.getByRole("link", { name: "Choose SSH setup" })).toBeInTheDocument()
  expect(screen.getByText("build-mac")).toBeInTheDocument()
  unmount()
  const saved = show({ ...host, inUse: true, sshHostId: "ssh-1" })
  expect(screen.getByRole("link", { name: "SSH setup" })).toHaveAttribute(
    "href",
    expect.stringContaining("sshHost=ssh-1")
  )
  saved.unmount()
  const far = show(host, { sshHere: false })
  expect(screen.queryByRole("link")).not.toBeInTheDocument()
  far.unmount()
  show({ ...host, kind: "environment", sshAlias: undefined, platform: "linux" })
  expect(screen.queryByRole("link")).not.toBeInTheDocument()
  expect(screen.queryByRole("button")).not.toBeInTheDocument()
})
