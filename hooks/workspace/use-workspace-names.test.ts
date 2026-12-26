import { renderHook } from "@testing-library/react"

import { useProjectStore } from "@/stores/project/project-store"
import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"

import { useWorkspaceNames } from "./use-workspace-names"

jest.mock("next-intl", () => {
  const t = (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${JSON.stringify(values)}` : key
  return { useTranslations: () => t }
})

const project = (id: string, name: string, extra: Partial<Project> = {}): Project =>
  ({ id, name, ...extra }) as Project

describe("useWorkspaceNames", () => {
  const initial = useProjectStore.getState().projects
  afterEach(() => useProjectStore.setState({ projects: initial }))

  it("names every workspace in the store's order and says which are archived", () => {
    useProjectStore.setState({
      projects: [project("b", "Beta"), project("a", "Alpha", { isArchived: true })],
    })
    const { result } = renderHook(() => useWorkspaceNames())

    expect(result.current.groups).toEqual([
      { id: "b", name: "Beta" },
      { id: "a", name: 'archivedName:{"name":"Alpha"}' },
    ])
    expect(result.current.byId.get("a")).toBe('archivedName:{"name":"Alpha"}')
    expect(result.current.byId.get("b")).toBe("Beta")
  })

  it("keeps the same answer until the workspaces change", () => {
    useProjectStore.setState({ projects: [project("a", "Alpha")] })
    const { result, rerender } = renderHook(() => useWorkspaceNames())
    const first = result.current
    rerender()
    expect(result.current).toBe(first)
  })
})
