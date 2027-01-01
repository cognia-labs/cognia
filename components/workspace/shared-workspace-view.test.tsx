/**
 * @jest-environment jsdom
 */

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, vars?: Record<string, unknown>) =>
    vars ? `${key}:${Object.values(vars).join(",")}` : key,
}))
const pushMock = jest.fn()
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: pushMock, replace: jest.fn() }),
  usePathname: () => "/workspace/shared",
}))
let mockOrgId: string | null | undefined = "org_a"
jest.mock("@/hooks/collab/use-current-collab-org", () => ({
  useCurrentCollabOrgId: () => mockOrgId,
}))
let mockTeamFilesReadable = true
const featureScopes: unknown[] = []
jest.mock("@/hooks/collab/use-collab-feature", () => ({
  useCollabFeature: (key: string, workspaceId: string | null) => {
    featureScopes.push([key, workspaceId])
    return { canRead: mockTeamFilesReadable }
  },
}))
jest.mock("@/components/feature-shell/feature-page-shell", () => ({
  FeaturePageShell: (props: { header: React.ReactNode; children: React.ReactNode }) => (
    <div>
      {props.header}
      {props.children}
    </div>
  ),
}))
jest.mock("@/components/feature-shell/feature-page-header", () => ({
  FeaturePageHeader: (props: {
    title: React.ReactNode
    context?: React.ReactNode
    status?: { label: string; testId?: string }
    back?: { href?: string }
    secondaryActions?: readonly { label: string; href?: string; testId?: string }[]
  }) => (
    <header data-testid="shared-header" data-back={props.back?.href}>
      <h1>{props.title}</h1>
      {props.context ? <span data-testid="shared-header-context">{props.context}</span> : null}
      {props.status ? <span data-testid={props.status.testId}>{props.status.label}</span> : null}
      {props.secondaryActions?.map((action) => (
        <a key={action.testId} href={action.href} data-testid={action.testId}>
          {action.label}
        </a>
      ))}
    </header>
  ),
}))
const sectionProps: Record<string, unknown[]> = {}
function stub(name: string) {
  function SectionStub(props: unknown) {
    ;(sectionProps[name] ??= []).push(props)
    return <section data-testid={`stub-${name}`} />
  }
  return SectionStub
}
jest.mock("./workspace-access-summary", () => ({ WorkspaceAccessSummary: stub("access") }))
jest.mock("./workspace-members", () => ({ WorkspaceMembers: stub("members") }))
jest.mock("./my-access-requests", () => ({ MyAccessRequests: stub("requests") }))
jest.mock("./run-grants", () => ({ RunGrants: stub("run-grants") }))
jest.mock("./workspace-activity", () => ({ WorkspaceActivity: stub("activity") }))
jest.mock("./shared-workspace-issues", () => ({ SharedWorkspaceIssues: stub("issues") }))
jest.mock("./shared-workspace-conversations", () => ({
  SharedWorkspaceConversations: stub("conversations"),
}))
jest.mock("@/lib/db/projects", () => ({
  getAllProjects: jest.fn(async () => []),
  loadActiveProjectId: jest.fn(async () => null),
  putProject: jest.fn(async () => undefined),
  changeProject: jest.fn(async () => undefined),
  deleteProjectRow: jest.fn(async () => undefined),
  persistActiveProjectId: jest.fn(async () => undefined),
}))
jest.mock("@/lib/plugin/messaging/hooks-system", () => ({
  getPluginEventHooks: () => ({
    dispatchProjectSwitch: jest.fn(),
    dispatchProjectUpdate: jest.fn(async () => undefined),
  }),
}))

import type React from "react"
import { act, fireEvent, render, screen } from "@testing-library/react"

import { parseFilesLocation } from "@/lib/files-library/deep-link"
import { replaceCollabWorkspaces } from "@/lib/db/collab-workspace-mirror"
import type { CollabWorkspaceMirrorRow } from "@/lib/db/collab-workspace-mirror-types"
import { upsertOrg } from "@/lib/db/identity"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { onWorkspaceDialogRequest } from "@/lib/workspace/workspace-dialog-request"
import { useProjectStore } from "@/stores/project/project-store"

import { SharedWorkspaceView } from "./shared-workspace-view"

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
  await getDb().collabOrgWorkspaces.clear()
  mockOrgId = "org_a"
  pushMock.mockReset()
  for (const key of Object.keys(sectionProps)) delete sectionProps[key]
  act(() => {
    useProjectStore.setState({ projects: [], activeProjectId: "local-1", loaded: true })
  })
})
afterAll(dbFixture.dispose)

type WorkspaceRow = CollabWorkspaceMirrorRow & { state?: string }

function row(overrides: Partial<WorkspaceRow> = {}): WorkspaceRow {
  return {
    id: "ws-1",
    orgId: "org_a",
    name: "Mercury",
    createdAt: 1,
    updatedAt: 2,
    fetchedAt: 3,
    ...overrides,
  }
}

describe("SharedWorkspaceView (F30)", () => {
  it("shows a shared workspace's access, roster, activity, issues and conversations", async () => {
    await replaceCollabWorkspaces("org_a", [row()])
    await upsertOrg({ id: "org_a", displayName: "Acme", createdAt: 1, updatedAt: 1 })
    render(<SharedWorkspaceView orgId="org_a" workspaceId="ws-1" />)

    expect(await screen.findByRole("heading", { name: "Mercury" })).toBeInTheDocument()
    expect(screen.getByTestId("shared-header")).toHaveAttribute("data-back", "/workspace")
    expect(await screen.findByTestId("shared-header-context")).toHaveTextContent("Acme")
    expect(screen.getByTestId("shared-workspace-read-only")).toHaveTextContent(
      "readOnlyDescription"
    )
    expect(screen.queryByTestId("shared-workspace-state")).not.toBeInTheDocument()
    expect(sectionProps.access?.at(-1)).toEqual({ workspaceId: "ws-1" })
    expect(sectionProps.members?.at(-1)).toEqual({
      workspaceId: "ws-1",
      onLeft: expect.any(Function),
    })
    expect(sectionProps.activity?.at(-1)).toEqual({ workspaceId: "ws-1" })
    for (const name of ["issues", "conversations"]) {
      expect(sectionProps[name]?.at(-1)).toEqual({ orgId: "org_a", workspaceId: "ws-1" })
    }
    // Viewing it changes no local workspace.
    expect(useProjectStore.getState().activeProjectId).toBe("local-1")
  })

  it.each(["archived", "retired"] as const)(
    "says a %s workspace is %s, in the header and the notice",
    async (state) => {
      await replaceCollabWorkspaces("org_a", [row({ state })])
      render(<SharedWorkspaceView orgId="org_a" workspaceId="ws-1" />)
      expect(await screen.findByTestId("shared-workspace-state")).toHaveTextContent(
        `state.${state}`
      )
      expect(screen.getByTestId("shared-workspace-read-only")).toHaveTextContent(
        `stateNote.${state}`
      )
      expect(sectionProps.access?.at(-1)).toEqual({ workspaceId: "ws-1" })
    }
  )

  it.each(["active", "archived"] as const)(
    "leads to the team files of this very workspace, without a local folder, when it is %s (G02)",
    async (state) => {
      await replaceCollabWorkspaces("org_a", [
        { ...row(), state } as Parameters<typeof replaceCollabWorkspaces>[1][number],
      ])
      render(<SharedWorkspaceView orgId="org_a" workspaceId="ws-1" />)
      const link = await screen.findByTestId("shared-workspace-team-files")
      const href = new URL(link.getAttribute("href")!, "https://cognia.example")
      expect(parseFilesLocation(href.searchParams).location.section).toEqual({
        kind: "team",
        workspaceId: "ws-1",
        path: "",
      })
      expect(featureScopes).toContainEqual(["team-files", "ws-1"])
    }
  )

  it("offers no team files where the server has them off (G02)", async () => {
    mockTeamFilesReadable = false
    try {
      await replaceCollabWorkspaces("org_a", [row()])
      render(<SharedWorkspaceView orgId="org_a" workspaceId="ws-1" />)
      expect(await screen.findByRole("heading", { name: "Mercury" })).toBeInTheDocument()
      expect(screen.queryByTestId("shared-workspace-team-files")).toBeNull()
    } finally {
      mockTeamFilesReadable = true
    }
  })

  it("drops the local mirror immediately when the member leaves the shared workspace (F29/F30)", async () => {
    await replaceCollabWorkspaces("org_a", [row()])
    render(<SharedWorkspaceView orgId="org_a" workspaceId="ws-1" />)
    expect(await screen.findByRole("heading", { name: "Mercury" })).toBeInTheDocument()
    const onLeft = (sectionProps.members?.at(-1) as { onLeft?: () => void } | undefined)?.onLeft
    expect(typeof onLeft).toBe("function")
    act(() => onLeft?.())
    expect(await screen.findByTestId("shared-workspace-gone")).toBeInTheDocument()
  })

  it("refuses a link without an org or a workspace", () => {
    render(<SharedWorkspaceView orgId={null} workspaceId="ws-1" />)
    expect(screen.getByTestId("shared-workspace-invalid")).toBeInTheDocument()
  })

  it("asks for a collaboration server when there is no org", async () => {
    mockOrgId = null
    render(<SharedWorkspaceView orgId="org_a" workspaceId="ws-1" />)
    expect(await screen.findByTestId("shared-workspace-no-org")).toBeInTheDocument()
  })

  it("names the other org instead of showing this org's same-id workspace (F25)", async () => {
    await replaceCollabWorkspaces("org_b", [row({ orgId: "org_b", name: "Not this one" })])
    await upsertOrg({ id: "org_b", displayName: "Beta Corp", createdAt: 1, updatedAt: 1 })
    render(<SharedWorkspaceView orgId="org_b" workspaceId="ws-1" />)
    expect(await screen.findByTestId("shared-workspace-other-org")).toHaveTextContent(
      "otherOrgDescription:Beta Corp"
    )
    expect(screen.queryByText("Not this one")).not.toBeInTheDocument()
  })

  it("offers management without switching to an archived local workspace", async () => {
    await replaceCollabWorkspaces("org_a", [row()])
    act(() => {
      useProjectStore.setState({
        projects: [{ id: "ws-1", name: "My Mercury", isArchived: true }] as never,
      })
    })
    const manage = jest.fn()
    const unsubscribe = onWorkspaceDialogRequest(manage)
    try {
      render(<SharedWorkspaceView orgId="org_a" workspaceId="ws-1" />)
      expect(await screen.findByTestId("shared-workspace-local")).toHaveTextContent("localArchived")
      fireEvent.click(screen.getByRole("button", { name: "manageLocal" }))
      expect(manage).toHaveBeenCalledWith({ kind: "manage", workspaceId: "ws-1" })
      expect(useProjectStore.getState().activeProjectId).toBe("local-1")
      expect(pushMock).not.toHaveBeenCalled()
    } finally {
      unsubscribe()
    }
  })

  it("opens a renewal in the member panel even when the directory is already local", async () => {
    await replaceCollabWorkspaces("org_a", [row()])
    act(() => {
      useProjectStore.setState({ projects: [{ id: "ws-1", name: "Local" }] as never })
    })
    const renewal = { userId: "usr_a", end: 900 }
    render(<SharedWorkspaceView orgId="org_a" workspaceId="ws-1" renewal={renewal} />)
    expect(await screen.findByTestId("stub-members")).toBeVisible()
    expect(sectionProps.members.at(-1)).toMatchObject({ workspaceId: "ws-1", renewal })
  })

  it("opens a workspace a local row stands for as itself", async () => {
    await replaceCollabWorkspaces("org_a", [row()])
    act(() => {
      useProjectStore.setState({
        projects: [{ id: "ws-1", name: "My Mercury" }] as never,
      })
    })
    render(<SharedWorkspaceView orgId="org_a" workspaceId="ws-1" />)
    expect(await screen.findByTestId("shared-workspace-local")).toHaveTextContent(
      "localTitle:My Mercury"
    )
    fireEvent.click(screen.getByTestId("shared-workspace-open-local"))
    expect(useProjectStore.getState().activeProjectId).toBe("ws-1")
    expect(pushMock).toHaveBeenCalledWith("/workspace")
  })

  it("says so when the workspace is no longer shared", async () => {
    render(<SharedWorkspaceView orgId="org_a" workspaceId="ws-gone" />)
    expect(await screen.findByTestId("shared-workspace-gone")).toBeInTheDocument()
    // Whoever was sent the link can ask for a seat from here (G01).
    expect(sectionProps.requests?.at(-1)).toEqual({ orgId: "org_a", workspaceId: "ws-gone" })
  })

  it("lists one's own requests without naming a workspace (G01)", async () => {
    render(<SharedWorkspaceView orgId="org_a" workspaceId={null} ownRequests />)
    expect(await screen.findByTestId("shared-workspace-own-requests")).toBeInTheDocument()
    expect(sectionProps.requests?.at(-1)).toEqual({ orgId: "org_a", workspaceId: null })
  })

  it("opens the members for a reviewer who has the workspace locally (G01)", async () => {
    await replaceCollabWorkspaces("org_a", [row()])
    act(() => {
      useProjectStore.setState({ projects: [{ id: "ws-1", name: "Local" }] as never })
    })
    render(<SharedWorkspaceView orgId="org_a" workspaceId="ws-1" reviewing />)
    expect(await screen.findByTestId("stub-members")).toBeVisible()
  })
})
