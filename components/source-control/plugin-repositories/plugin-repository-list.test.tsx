const toastError = jest.fn()
jest.mock("sonner", () => ({ toast: { error: (text: string) => toastError(text) } }))
jest.mock("@/lib/selection/plugin-catalog", () => ({
  pluginDisplayName: (id: string) => `Plugin ${id}`,
}))

import { act, fireEvent, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import type { PluginRepositories } from "@/hooks/scm/use-plugin-repositories"
import type { ScmProvider } from "@/lib/scm/provider-registry"
import type { PluginRepositoryRow } from "@/lib/scm/provider-watch"
import { PLUGIN_GROUP_LIMIT, PluginRepositoryList } from "./plugin-repository-list"

const provider = (extra: Partial<ScmProvider> = {}): ScmProvider => ({
  id: "acme:depot",
  pluginId: "acme",
  label: "Acme VCS",
  actions: [
    { id: "sync", label: "Get latest", on: "repository" },
    { id: "submit", label: "Submit", on: "group", groups: ["open"], confirm: "Send it all?" },
    { id: "revert", label: "Revert", on: "file", destructive: true },
  ],
  listRepositories: jest.fn(),
  readRepository: jest.fn(),
  readDiff: jest.fn(),
  runAction: jest.fn(async () => {}),
  ...extra,
})

const row = (extra: Partial<PluginRepositoryRow> = {}): PluginRepositoryRow => ({
  key: "k",
  provider: provider(),
  repository: { id: "r1", label: "Engine", location: "//depot/engine" },
  snapshot: {
    headline: "main",
    groups: [
      {
        id: "open",
        label: "Opened",
        changes: [{ path: "src/a.c", status: "modified", detail: "#42" }],
      },
      { id: "shelved", label: "Shelved", changes: [{ path: "src/b.c", status: "added" }] },
      { id: "none", label: "Nothing here", changes: [] },
    ],
  },
  error: null,
  ...extra,
})

function show(over: Partial<PluginRepositories> = {}, startOpen = true) {
  const onSelect = jest.fn()
  const refresh = jest.fn(async () => {})
  render(
    <PluginRepositoryList
      repositories={{ rows: [row()], failures: [], refresh, ...over }}
      selection={null}
      onSelect={onSelect}
      startOpen={startOpen}
    />
  )
  return { onSelect, refresh }
}

async function pick(menu: string, action: string) {
  const user = userEvent.setup()
  await user.click(screen.getByTestId(menu))
  await user.click(await screen.findByTestId(`${menu}-${action}`))
}

beforeEach(() => jest.clearAllMocks())

describe("PluginRepositoryList", () => {
  it("says whose they are, and opens one to its groups", () => {
    show({}, false)
    expect(screen.getByText("Acme VCS")).toHaveAttribute("title", "Shown by the plugin Plugin acme")
    expect(screen.queryByTestId("change-item-src/a.c")).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId("repository-row-k"))
    expect(screen.getByTestId("change-item-src/a.c")).toHaveTextContent("#42")
    expect(screen.getByTestId("group-toggle-plugin:shelved")).toHaveTextContent("Shelved1")
    expect(screen.queryByText("Nothing here")).not.toBeInTheDocument()
  })

  it("opens a file by repository, group and path", () => {
    const { onSelect } = show()
    fireEvent.click(screen.getByTestId("change-item-src/b.c"))
    expect(onSelect).toHaveBeenCalledWith({ key: "k", groupId: "shelved", path: "src/b.c" })
  })

  it("only lists files where the provider shows no contents", () => {
    const { onSelect } = show({ rows: [row({ provider: provider({ readDiff: undefined }) })] })
    fireEvent.click(screen.getByTestId("change-item-src/b.c"))
    expect(onSelect).not.toHaveBeenCalled()
  })

  it("never offers what is Git's", () => {
    show()
    expect(screen.queryByTestId("stage-src/a.c")).not.toBeInTheDocument()
    expect(screen.queryByTestId("discard-src/a.c")).not.toBeInTheDocument()
  })

  it("offers an action only where it belongs, and reads again after it", async () => {
    const shown = row()
    const { refresh } = show({ rows: [shown] })
    expect(screen.queryByTestId("plugin-actions-group-shelved")).not.toBeInTheDocument()
    await pick("plugin-actions-repository-r1", "sync")
    expect(shown.provider.runAction).toHaveBeenCalledWith("sync", { repositoryId: "r1" })
    expect(refresh).toHaveBeenCalledWith("k")
  })

  it("asks first what the plugin wants asked, naming who will do it", async () => {
    const shown = row()
    show({ rows: [shown] })
    await pick("plugin-actions-group-open", "submit")
    const question = await screen.findByTestId("plugin-action-confirm")
    expect(question).toHaveTextContent("Send it all?")
    expect(question).toHaveTextContent("Plugin acme")
    expect(shown.provider.runAction).not.toHaveBeenCalled()
    await act(async () => void fireEvent.click(screen.getByTestId("plugin-action-confirm-confirm")))
    expect(shown.provider.runAction).toHaveBeenCalledWith("submit", {
      repositoryId: "r1",
      groupId: "open",
    })
  })

  it("names no plugin for a repository the app itself shows", async () => {
    show({ rows: [row({ provider: provider({ pluginId: null }) })] })
    expect(screen.getByText("Acme VCS")).not.toHaveAttribute("title")
    await pick("plugin-actions-group-open", "submit")
    const question = await screen.findByTestId("plugin-action-confirm")
    expect(question).toHaveTextContent("Send it all?")
    expect(question).not.toHaveTextContent("Plugin")
  })

  it("asks about a destructive action by itself, and drops it on no", async () => {
    const shown = row()
    const { refresh } = show({ rows: [shown] })
    await pick("plugin-actions-file-src/a.c", "revert")
    expect(await screen.findByTestId("plugin-action-confirm")).toHaveTextContent("src/a.c")
    await act(async () => void fireEvent.click(screen.getByTestId("plugin-action-confirm-cancel")))
    expect(shown.provider.runAction).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })

  it("shows what the plugin said when an action failed, and looks at the result", async () => {
    const runAction = jest.fn().mockRejectedValue(new Error("not logged in"))
    const { refresh } = show({ rows: [row({ provider: provider({ runAction }) })] })
    await pick("plugin-actions-repository-r1", "sync")
    expect(toastError).toHaveBeenCalledWith("Get latest failed: not logged in")
    expect(refresh).toHaveBeenCalledWith("k")
  })

  it("tells a repository without changes from one that could not be read", () => {
    const { refresh } = show({
      rows: [
        row({ snapshot: { groups: [] } }),
        row({ key: "k2", snapshot: null, error: "server down" }),
      ],
    })
    expect(screen.getAllByText("No changes")).toHaveLength(1)
    expect(screen.getByTestId("sc-read-error")).toHaveTextContent("server down")
    fireEvent.click(screen.getByRole("button", { name: /retry/i }))
    expect(refresh).toHaveBeenCalledWith("k2")
  })

  it("names a provider that could not say what it has", () => {
    const broken = provider()
    show({ rows: [], failures: [{ provider: broken, error: "no client" }] })
    expect(screen.getByText("Acme VCS")).toBeInTheDocument()
    expect(screen.getByTestId("plugin-provider-error-acme:depot")).toHaveTextContent("no client")
  })

  it("draws the rest of a very long group on request", () => {
    const changes = Array.from({ length: PLUGIN_GROUP_LIMIT + 3 }, (_, index) => ({
      path: `f${index}`,
      status: "modified" as const,
    }))
    show({ rows: [row({ snapshot: { groups: [{ id: "g", label: "G", changes }] } })] })
    expect(screen.getAllByTestId(/^change-item-/)).toHaveLength(PLUGIN_GROUP_LIMIT)
    fireEvent.click(screen.getByText("3 more files"))
    expect(screen.getAllByTestId(/^change-item-/)).toHaveLength(PLUGIN_GROUP_LIMIT + 3)
  })
})
