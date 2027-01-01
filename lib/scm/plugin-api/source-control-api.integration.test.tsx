/**
 * A plugin of its own, written against the public contract only, from its
 * registration through the page to its unload, over the same path the plugin
 * manager takes (`module-plugin-api`).
 */
jest.mock("@/components/source-control/diff-viewer", () => ({
  DiffLoading: () => null,
  DiffViewer: ({ diff }: { diff: { oldContent: string; newContent: string } }) => (
    <pre data-testid="viewer">{`${diff.oldContent}>${diff.newContent}`}</pre>
  ),
}))

import { act, fireEvent, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import type {
  PluginScmChangeEvent,
  PluginSourceControlAPI,
} from "@cognia/plugin-contract/lib/plugin/api/source-control-api"
import { PluginRepositoriesView } from "@/components/source-control/plugin-repositories/plugin-repositories-view"
import { usePluginRepositories } from "@/hooks/scm/use-plugin-repositories"
import {
  buildModulePluginNamespace,
  preloadModulePluginApis,
  unloadModulePluginApis,
} from "@/lib/plugin/core/module-plugin-api"
import { getPermissionGuard, resetPermissionGuard } from "@/lib/plugin/security/permission-guard"
import type { ModulePluginApiHost } from "@/types/plugin/module-plugin-api"

const PLUGIN = "acceptance-vcs"
const host = {} as ModulePluginApiHost

/** A tiny system with one file that is checked out, locked and given back. */
function activateFakePlugin(ctx: { sourceControl: PluginSourceControlAPI }) {
  const files = new Map([["src/a.c", "two"]])
  const listeners = new Set<(event: PluginScmChangeEvent) => void>()
  const reads: string[] = []
  ctx.sourceControl.registerProvider({
    id: "depot",
    label: "Acme VCS",
    actions: [{ id: "revert", label: "Give back", on: "file", confirm: "Drop the edit?" }],
    async listRepositories() {
      return [
        { id: "engine", label: "Engine" },
        { id: "tools", label: "Tools" },
      ]
    },
    async readRepository(id) {
      reads.push(id)
      const changes = [...files.keys()].map((path) => ({ path, status: "modified" as const }))
      return {
        headline: "//main",
        groups: [{ id: "open", label: "Checked out", changes: id === "engine" ? changes : [] }],
      }
    },
    readDiff: async ({ path }) => ({ before: "one", after: files.get(path) ?? null }),
    async runAction(_action, { path }) {
      files.delete(path!)
    },
    onDidChange(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  })
  return {
    reads,
    listeners,
    edit(path: string) {
      files.set(path, "edited")
      for (const listener of listeners) listener({ repositoryId: "engine" })
    },
  }
}

function Page() {
  return (
    <PluginRepositoriesView repositories={usePluginRepositories()}>
      <p>no git here</p>
    </PluginRepositoriesView>
  )
}

it("shows a plugin's repository, follows it, lets it act, and forgets it on unload", async () => {
  resetPermissionGuard()
  getPermissionGuard().registerPlugin(PLUGIN, ["scm:provide"])
  await preloadModulePluginApis()
  render(<Page />)
  expect(screen.getByText("no git here")).toBeInTheDocument()

  let plugin!: ReturnType<typeof activateFakePlugin>
  await act(async () => {
    plugin = activateFakePlugin({
      sourceControl: buildModulePluginNamespace("sourceControl", PLUGIN, host),
    })
  })
  // No commit box, no push: only what the provider can do.
  expect(screen.getByText("Acme VCS")).toBeInTheDocument()
  expect(screen.queryByTestId("commit-box")).not.toBeInTheDocument()
  expect(screen.queryByTestId("discard-src/a.c")).not.toBeInTheDocument()
  await act(async () => void fireEvent.click(screen.getByTestId("change-item-src/a.c")))
  expect(screen.getByTestId("viewer")).toHaveTextContent("one>two")

  // A change is followed by reading the one repository it is in.
  plugin.reads.length = 0
  await act(async () => {
    plugin.edit("src/b.c")
    await new Promise((resolve) => setTimeout(resolve, 250))
  })
  expect(screen.getByTestId("change-item-src/b.c")).toBeInTheDocument()
  expect(plugin.reads).toEqual(["engine"])

  const user = userEvent.setup()
  await user.click(screen.getByTestId("plugin-actions-file-src/a.c"))
  await user.click(await screen.findByTestId("plugin-actions-file-src/a.c-revert"))
  await user.click(await screen.findByTestId("plugin-action-confirm-confirm"))
  expect(screen.queryByTestId("change-item-src/a.c")).not.toBeInTheDocument()

  await act(() => unloadModulePluginApis(PLUGIN, host))
  expect(screen.queryByText("Acme VCS")).not.toBeInTheDocument()
  expect(screen.getByText("no git here")).toBeInTheDocument()
  expect(plugin.listeners.size).toBe(0)
})
