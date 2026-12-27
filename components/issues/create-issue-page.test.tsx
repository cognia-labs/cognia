/**
 * @jest-environment jsdom
 */

jest.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }))

const mockCreateIssue = jest.fn()
const mockCreateWithProject = jest.fn()
const mockListTakenProjectKeys = jest.fn()
const mockGetCollabWorkspace = jest.fn()
const mockEnqueueCollabMutation = jest.fn()
jest.mock("@/lib/issues/service", () => ({
  createIssueRecord: (...a: unknown[]) => mockCreateIssue(...a),
  createIssueProjectWithFirstIssue: (...a: unknown[]) => mockCreateWithProject(...a),
}))
jest.mock("@/lib/db/issue-projects", () => ({
  listTakenProjectKeys: (...a: unknown[]) => mockListTakenProjectKeys(...a),
}))
jest.mock("@/hooks/collab/use-current-collab-org", () => ({ useCurrentCollabOrgId: () => "org-1" }))
jest.mock("@/lib/db/collab-workspace-mirror", () => ({
  getCollabWorkspace: (...a: unknown[]) => mockGetCollabWorkspace(...a),
}))
jest.mock("@/lib/db/mobile-outbound-queue", () => ({
  enqueueCollabMutation: (...a: unknown[]) => mockEnqueueCollabMutation(...a),
}))
const ADA = "usr_aaaaaaaaaaaaaaaaaaaaaaaa"
let mockCollabSelf: { userId: string; label?: string } | null | undefined = undefined
jest.mock("@/hooks/issues/use-collab-self", () => ({
  ...jest.requireActual("@/hooks/issues/use-collab-self"),
  useCollabSelf: () => mockCollabSelf,
}))
jest.mock("@/lib/issues/collab-actor", () => ({
  ...jest.requireActual("@/lib/issues/collab-actor"),
  readCollabSelf: async () => mockCollabSelf ?? null,
}))
let mockPickerProps: Record<string, unknown> = {}
jest.mock("./assignee-picker", () => ({
  ...jest.requireActual("./assignee-picker"),
  AssigneePicker: (props: Record<string, unknown>) => {
    mockPickerProps = props
    return <div data-testid="assignee-picker-stub" />
  },
}))
const mockReloadMembers = jest.fn()
const mockMembersFor = jest.fn((_workspaceId: string | null | undefined) => ({
  options: [] as unknown[],
  reload: mockReloadMembers,
}))
jest.mock("@/hooks/issues/use-collab-assignee-members", () => ({
  useCollabAssigneeMembers: (workspaceId: string | null | undefined) => mockMembersFor(workspaceId),
}))
// The real renderer pulls in Shiki/mermaid — far heavier than this suite needs.
jest.mock("@/components/chat/markdown-renderer", () => ({
  MarkdownRenderer: ({ content }: { content: string }) => (
    <div data-testid="markdown-stub">{content}</div>
  ),
}))
const mockToastError = jest.fn()
const mockToastMessage = jest.fn()
const mockToastSuccess = jest.fn()
jest.mock("sonner", () => ({
  toast: {
    success: (...a: unknown[]) => mockToastSuccess(...a),
    info: jest.fn(),
    message: (...a: unknown[]) => mockToastMessage(...a),
    error: (...a: unknown[]) => mockToastError(...a),
  },
}))
// AI client resolution is mocked at the transport seam; the assist module
// itself is exercised through the real prompt/cleanup path.
const mockComplete = jest.fn()
const mockBuildUtility = jest.fn()
const mockBuildHeadless = jest.fn()
jest.mock("@/lib/ai/generation/utility-client", () => ({
  buildUtilityLlmClient: (...a: unknown[]) => mockBuildUtility(...a),
}))
jest.mock("@/lib/ai/headless-turn-llm-client", () => ({
  buildHeadlessTurnLlmClient: (...a: unknown[]) => mockBuildHeadless(...a),
}))

import userEvent from "@testing-library/user-event"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { LabelRow } from "@/types/labels"
import type { IssueCycle } from "@cognia/plugin-contract/types/issues/index"
import type { UnifiedIssueItem } from "@/types/issues/unified"
import {
  applyMarkdownFormat,
  CreateIssuePage,
  type CreateIssuePageProps,
} from "./create-issue-page"

const PROJECT = {
  id: "p1",
  projectId: "w1",
  key: "MERC",
  name: "Mercury",
  status: "planned" as const,
  priority: "none" as const,
  resources: [],
  createdAt: 1,
  updatedAt: 1,
}

const LABELS: LabelRow[] = [
  {
    id: "l1",
    scope: "issue",
    name: "Bug",
    color: "#ef4444",
    sortOrder: 0,
    createdAt: 1,
    updatedAt: 1,
  },
  { id: "l2", scope: "issue", name: "Docs", sortOrder: 1, createdAt: 1, updatedAt: 1 },
]

function makeIssue(sourceId: string, identifier: string, title: string): UnifiedIssueItem {
  return {
    unifiedId: `local:${sourceId}`,
    kind: "local",
    sourceId,
    identifier,
    title,
    status: "backlog",
    statusCategory: "unstarted",
    priority: "none",
    labelIds: [],
    order: 0,
    createdAt: 1,
    updatedAt: 1,
    origin: { deepLinkHref: "#" },
    capabilities: {
      canEdit: true,
      canMove: true,
      canAssign: true,
      canRun: true,
      canComment: true,
      canDelete: true,
      canManageLabels: true,
      canMoveProject: true,
    },
  }
}

const ISSUES: UnifiedIssueItem[] = [
  makeIssue("i1", "DEMO-1", "Fix login redirect loop"),
  makeIssue("i2", "DEMO-2", "Add dark mode toggle"),
  makeIssue("i3", "DEMO-3", "Login loop on mobile"),
]

const CYCLES: IssueCycle[] = [
  {
    id: "cy1",
    projectId: "w1",
    kind: "cycle",
    name: "Sprint 1",
    status: "active",
    externalRefs: [],
    externalKeys: [],
    createdAt: 1,
    updatedAt: 1,
  },
]

function baseProps(overrides: Partial<CreateIssuePageProps> = {}): CreateIssuePageProps {
  return {
    open: true,
    onOpenChange: jest.fn(),
    projectId: "w1",
    projects: [PROJECT],
    labels: LABELS,
    cycles: CYCLES,
    ...overrides,
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  mockListTakenProjectKeys.mockResolvedValue(new Set<string>())
  mockCreateIssue.mockResolvedValue({ id: "iss_1" })
  mockCreateWithProject.mockResolvedValue({ project: { id: "p-new" }, issue: { id: "iss_2" } })
  mockGetCollabWorkspace.mockResolvedValue(undefined)
  mockEnqueueCollabMutation.mockResolvedValue({ id: "op_1" })
  mockBuildUtility.mockReturnValue({ complete: (...a: unknown[]) => mockComplete(...a) })
  mockBuildHeadless.mockReturnValue(null)
  localStorage.clear()
})

// ── variant param + switcher ────────────────────────────────────────────────

describe("CreateIssuePage", () => {
  function renderPage(overrides: Partial<CreateIssuePageProps> = {}) {
    const props = baseProps({ issues: ISSUES, ...overrides })
    render(<CreateIssuePage {...props} />)
    return props
  }

  it("lays out the GitHub shape: write/preview tabs, sidebar, live card preview", async () => {
    renderPage()
    expect(await screen.findByTestId("create-page")).toBeInTheDocument()
    expect(screen.getByTestId("create-tab-write")).toHaveAttribute("aria-selected", "true")
    expect(screen.getByTestId("create-tab-preview")).toBeInTheDocument()
    expect(screen.getByTestId("create-relationships")).toBeInTheDocument()
    // Live card preview shows the identifier the chosen container will mint.
    expect(screen.getByTestId("create-card-preview")).toHaveTextContent("MERC-?")
    expect(
      screen.getByTestId("create-card-preview").querySelector("span.tabular-nums")
    ).toHaveClass("rounded-pill")
    for (const testId of [
      "create-field-status",
      "create-field-priority",
      "assignee-picker-stub",
      "create-field-labels",
      "create-issue-project",
      "create-field-cycle",
      "create-field-due",
      "create-field-estimate",
    ]) {
      expect(screen.getByTestId(testId)).toBeInTheDocument()
    }
  })

  it("switches between the editor and a rendered markdown preview", async () => {
    const user = userEvent.setup()
    renderPage()
    await user.click(await screen.findByTestId("create-tab-preview"))
    expect(screen.getByTestId("create-description-preview")).toHaveTextContent(
      "create.nothingToPreview"
    )
    await user.click(screen.getByTestId("create-tab-write"))
    await user.type(screen.getByTestId("create-issue-description"), "**bold** body")
    await user.click(screen.getByTestId("create-tab-preview"))
    expect(screen.getByTestId("markdown-stub")).toHaveTextContent("**bold** body")
  })

  it("files into the chosen container with the service's request shape", async () => {
    const user = userEvent.setup()
    const props = renderPage({ onCreated: jest.fn() })
    await user.type(await screen.findByTestId("create-issue-title"), "Plain work")
    await user.click(screen.getByTestId("create-issue-submit"))
    await waitFor(() =>
      expect(mockCreateIssue).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: "w1",
          issueProjectId: PROJECT.id,
          title: "Plain work",
          by: { kind: "human" },
        })
      )
    )
    expect(mockCreateWithProject).not.toHaveBeenCalled()
    expect(props.onCreated).toHaveBeenCalledWith("iss_1")
  })

  it("creates a workspace's first container and its first issue in one write", async () => {
    const user = userEvent.setup()
    const props = renderPage({ projects: [], onCreated: jest.fn() })
    await user.type(await screen.findByTestId("create-issue-project-name"), "Venus")
    await user.type(screen.getByTestId("create-issue-title"), "First work")
    await user.click(screen.getByTestId("create-issue-submit"))
    await waitFor(() => expect(mockCreateWithProject).toHaveBeenCalledTimes(1))
    const [projectInput, request] = mockCreateWithProject.mock.calls[0]
    expect(projectInput).toMatchObject({ projectId: "w1", name: "Venus" })
    expect(request).toMatchObject({ title: "First work", by: { kind: "human" } })
    expect(request).not.toHaveProperty("issueProjectId")
    expect(mockCreateIssue).not.toHaveBeenCalled()
    expect(props.onCreated).toHaveBeenCalledWith("iss_2")
  })

  it("hands a shared-workspace create to the caller to follow, by its queue row", async () => {
    mockGetCollabWorkspace.mockResolvedValue({ orgId: "org-1" })
    const user = userEvent.setup()
    const props = renderPage({ onSharedQueued: jest.fn(), onCreated: jest.fn() })
    await user.click(await screen.findByTestId("create-issue-destination"))
    await user.click(await screen.findByRole("option", { name: "create.destinationShared" }))
    await user.type(screen.getByTestId("create-issue-title"), "Shared work")
    await user.click(screen.getByTestId("create-issue-submit"))
    await waitFor(() => expect(props.onSharedQueued).toHaveBeenCalledWith("op_1"))
    expect(mockEnqueueCollabMutation).toHaveBeenCalledWith(
      expect.objectContaining({
        command: "collab_issue_create",
        orgId: "org-1",
        payload: expect.objectContaining({ priority: "none" }),
      })
    )
    expect(props.onCreated).not.toHaveBeenCalled()
    expect(mockCreateIssue).not.toHaveBeenCalled()
  })

  it("carries the chosen priority onto a shared create instead of dropping it", async () => {
    mockGetCollabWorkspace.mockResolvedValue({ orgId: "org-1" })
    const user = userEvent.setup()
    const props = renderPage({ onSharedQueued: jest.fn() })
    await user.click(await screen.findByTestId("create-issue-destination"))
    await user.click(await screen.findByRole("option", { name: "create.destinationShared" }))
    await user.click(screen.getByTestId("create-field-priority"))
    await user.click(await screen.findByRole("option", { name: "priority.high" }))
    await user.type(screen.getByTestId("create-issue-title"), "Shared work")
    await user.click(screen.getByTestId("create-issue-submit"))
    await waitFor(() => expect(props.onSharedQueued).toHaveBeenCalledWith("op_1"))
    expect(mockEnqueueCollabMutation).toHaveBeenCalledWith(
      expect.objectContaining({
        command: "collab_issue_create",
        payload: expect.objectContaining({ title: "Shared work", priority: "high" }),
      })
    )
  })

  describe("a shared create names its assignee on the plane (ADR-0149 §10)", () => {
    afterEach(() => {
      mockCollabSelf = undefined
      mockMembersFor.mockImplementation(() => ({ options: [], reload: mockReloadMembers }))
    })

    async function openShared() {
      mockGetCollabWorkspace.mockResolvedValue({ orgId: "org-1" })
      const user = userEvent.setup()
      const props = renderPage({ onSharedQueued: jest.fn() })
      return { user, props }
    }

    it("sends Me as the signed-in person, under their own name", async () => {
      mockCollabSelf = { userId: ADA, label: "Ada" }
      const { user, props } = await openShared()
      await user.click(screen.getByTestId("create-assign-me"))
      await user.click(await screen.findByTestId("create-issue-destination"))
      await user.click(await screen.findByRole("option", { name: "create.destinationShared" }))
      await user.type(screen.getByTestId("create-issue-title"), "Shared work")
      await user.click(screen.getByTestId("create-issue-submit"))
      await waitFor(() => expect(props.onSharedQueued).toHaveBeenCalledWith("op_1"))
      expect(mockEnqueueCollabMutation).toHaveBeenCalledWith(
        expect.objectContaining({
          command: "collab_issue_create",
          payload: expect.objectContaining({
            assignee: { kind: "human", id: ADA, label: "Ada" },
          }),
        })
      )
    })

    it("refuses Me with nobody signed in instead of filing it unassigned", async () => {
      mockCollabSelf = null
      const { user, props } = await openShared()
      // Picked while the destination was still local, where Me is fine.
      await user.click(screen.getByTestId("create-assign-me"))
      await user.click(await screen.findByTestId("create-issue-destination"))
      await user.click(await screen.findByRole("option", { name: "create.destinationShared" }))
      await user.type(screen.getByTestId("create-issue-title"), "Shared work")
      await user.click(screen.getByTestId("create-issue-submit"))
      expect(await screen.findByTestId("create-issue-error")).toHaveTextContent(
        "assignee.sharedRefusal.anonymous-human"
      )
      expect(mockEnqueueCollabMutation).not.toHaveBeenCalled()
      expect(props.onSharedQueued).not.toHaveBeenCalled()
    })

    const BOB = "usr_bbbbbbbbbbbbbbbbbbbbbbbb"
    const bob = {
      key: `human:${BOB}`,
      actor: { kind: "human", id: BOB, label: "Bob" },
      group: "member",
    }

    it("offers the workspace's members once the destination is shared, and asks again on open", async () => {
      mockCollabSelf = { userId: ADA, label: "Ada" }
      mockMembersFor.mockImplementation((workspaceId) => ({
        options: workspaceId ? [bob] : [],
        reload: mockReloadMembers,
      }))
      const { user, props } = await openShared()
      expect(mockPickerProps.members).toBeUndefined()
      await user.click(await screen.findByTestId("create-issue-destination"))
      await user.click(await screen.findByRole("option", { name: "create.destinationShared" }))
      expect(mockMembersFor).toHaveBeenLastCalledWith("w1")
      expect(mockPickerProps).toMatchObject({ shared: { selfUserId: ADA }, members: [bob] })
      act(() => (mockPickerProps.onOpenChange as (open: boolean) => void)(true))
      expect(mockReloadMembers).toHaveBeenCalledTimes(1)

      act(() => (mockPickerProps.onChange as (actor: unknown) => void)(bob.actor))
      await user.type(screen.getByTestId("create-issue-title"), "Shared work")
      await user.click(screen.getByTestId("create-issue-submit"))
      await waitFor(() => expect(props.onSharedQueued).toHaveBeenCalledWith("op_1"))
      expect(mockEnqueueCollabMutation).toHaveBeenCalledWith(
        expect.objectContaining({
          payload: expect.objectContaining({ assignee: bob.actor }),
        })
      )
    })

    it("drops a member assignee when the destination goes back to local", async () => {
      mockCollabSelf = { userId: ADA, label: "Ada" }
      const { user } = await openShared()
      await user.click(await screen.findByTestId("create-issue-destination"))
      await user.click(await screen.findByRole("option", { name: "create.destinationShared" }))
      act(() => (mockPickerProps.onChange as (actor: unknown) => void)(bob.actor))
      expect(mockPickerProps.value).toEqual(bob.actor)

      await user.click(await screen.findByTestId("create-issue-destination"))
      await user.click(await screen.findByRole("option", { name: "create.destinationLocal" }))
      expect(mockPickerProps.value).toBeNull()
      expect(mockPickerProps.shared).toBeUndefined()
    })

    it("disables the Assign me shortcut on a shared create with nobody signed in", async () => {
      mockCollabSelf = null
      const { user } = await openShared()
      await user.click(await screen.findByTestId("create-issue-destination"))
      await user.click(await screen.findByRole("option", { name: "create.destinationShared" }))
      expect(screen.getByTestId("create-assign-me")).toBeDisabled()
      expect(screen.getByTestId("create-assign-me-refusal")).toHaveTextContent(
        "assignee.sharedRefusal.anonymous-human"
      )
    })
  })

  it("picks a parent through the relationships row", async () => {
    const user = userEvent.setup()
    const props = renderPage()
    await user.click(await screen.findByTestId("create-field-parent"))
    await user.click(await screen.findByTestId("create-field-parent-option-i1"))
    await user.type(screen.getByTestId("create-issue-title"), "Child work")
    await user.click(screen.getByTestId("create-issue-submit"))
    await waitFor(() =>
      expect(mockCreateIssue).toHaveBeenCalledWith(expect.objectContaining({ parentId: "i1" }))
    )
    expect(props.onOpenChange).toHaveBeenCalledWith(false)
  })

  it("stages a sub-issue once a parent is picked, ignoring an illegal stage", async () => {
    const user = userEvent.setup()
    renderPage()
    expect(screen.queryByTestId("create-field-stage")).not.toBeInTheDocument()
    await user.click(await screen.findByTestId("create-field-parent"))
    await user.click(await screen.findByTestId("create-field-parent-option-i1"))
    fireEvent.change(screen.getByTestId("create-field-stage"), { target: { value: "0" } })
    expect(screen.getByTestId("create-field-stage")).toHaveValue(null)
    fireEvent.change(screen.getByTestId("create-field-stage"), { target: { value: "2" } })
    await user.type(screen.getByTestId("create-issue-title"), "Step two")
    await user.click(screen.getByTestId("create-issue-submit"))
    await waitFor(() =>
      expect(mockCreateIssue).toHaveBeenCalledWith(
        expect.objectContaining({ parentId: "i1", stage: 2 })
      )
    )
  })

  it("clears the stage along with the parent", async () => {
    const user = userEvent.setup()
    renderPage()
    await user.click(await screen.findByTestId("create-field-parent"))
    await user.click(await screen.findByTestId("create-field-parent-option-i1"))
    fireEvent.change(screen.getByTestId("create-field-stage"), { target: { value: "3" } })
    await user.click(screen.getByTestId("create-field-parent-clear"))
    expect(screen.queryByTestId("create-field-stage")).not.toBeInTheDocument()
    await user.type(screen.getByTestId("create-issue-title"), "Loose")
    await user.click(screen.getByTestId("create-issue-submit"))
    await waitFor(() => expect(mockCreateIssue).toHaveBeenCalled())
    expect(mockCreateIssue.mock.calls[0][0]).not.toHaveProperty("stage")
  })

  it("collects blockers as chips and submits their ids", async () => {
    const user = userEvent.setup()
    renderPage()
    await user.click(await screen.findByTestId("create-field-blockedby"))
    await user.click(await screen.findByTestId("create-field-blockedby-option-i2"))
    expect(screen.getByTestId("create-blockedby-chip-i2")).toHaveTextContent("DEMO-2")
    // A claimed row can't be picked again.
    await user.click(screen.getByTestId("create-field-blockedby"))
    expect(screen.getByTestId("create-field-blockedby-option-i2")).toHaveAttribute(
      "aria-disabled",
      "true"
    )
    await user.keyboard("{Escape}")
    await user.type(screen.getByTestId("create-issue-title"), "Blocked work")
    await user.click(screen.getByTestId("create-issue-submit"))
    await waitFor(() =>
      expect(mockCreateIssue).toHaveBeenCalledWith(expect.objectContaining({ blockedBy: ["i2"] }))
    )
  })

  it("removes a blocker chip before submitting", async () => {
    const user = userEvent.setup()
    renderPage()
    await user.click(await screen.findByTestId("create-field-blockedby"))
    await user.click(await screen.findByTestId("create-field-blockedby-option-i1"))
    await user.click(screen.getByTestId("create-blockedby-remove-i1"))
    expect(screen.queryByTestId("create-blockedby-chip-i1")).not.toBeInTheDocument()
  })

  it("hides relationships entirely without local issues", () => {
    renderPage({ issues: [] })
    expect(screen.queryByTestId("create-relationships")).not.toBeInTheDocument()
  })
})

// ── D · page: markdown toolbar, templates, AI, drafts ───────────────────────

describe("applyMarkdownFormat", () => {
  it("wraps the selection for bold", () => {
    const edit = applyMarkdownFormat("hello", 0, 5, "bold")
    expect(edit.value).toBe("**hello**")
    expect(edit.selectionStart).toBe(2)
    expect(edit.selectionEnd).toBe(7)
  })

  it("inserts empty marks when nothing is selected", () => {
    const edit = applyMarkdownFormat("", 0, 0, "code")
    expect(edit.value).toBe("``")
    expect(edit.selectionStart).toBe(1)
  })

  it("builds a link and lands the caret on the url", () => {
    const edit = applyMarkdownFormat("site", 0, 4, "link")
    expect(edit.value).toBe("[site](url)")
    expect(edit.selectionStart).toBe(7)
    expect(edit.selectionEnd).toBe(10)
  })

  it("prefixes every selected line for lists", () => {
    const edit = applyMarkdownFormat("a\nb", 0, 3, "bullet")
    expect(edit.value).toBe("- a\n- b")
  })

  it("numbers lines sequentially", () => {
    const edit = applyMarkdownFormat("a\nb\nc", 0, 5, "number")
    expect(edit.value).toBe("1. a\n2. b\n3. c")
  })

  it("does not double-prefix a line that already has a marker", () => {
    const edit = applyMarkdownFormat("- a\nb", 0, 5, "bullet")
    expect(edit.value).toBe("- a\n- b")
  })

  it("inserts a task-list item", () => {
    const edit = applyMarkdownFormat("todo", 0, 4, "task")
    expect(edit.value).toBe("- [ ] todo")
  })
})

describe("CreateIssuePage v2", () => {
  function renderPage(overrides: Partial<CreateIssuePageProps> = {}) {
    const props = baseProps({ issues: ISSUES, ...overrides })
    render(<CreateIssuePage {...props} />)
    return props
  }

  it("renders the toolbar, templates and AI controls", () => {
    renderPage()
    expect(screen.getByTestId("md-toolbar")).toBeInTheDocument()
    expect(screen.getByTestId("md-bold")).toBeInTheDocument()
    expect(screen.getByTestId("create-templates")).toBeInTheDocument()
    expect(screen.getByTestId("create-ai")).toBeInTheDocument()
  })

  it("hides the toolbar on the preview tab", async () => {
    const user = userEvent.setup()
    renderPage()
    await user.click(screen.getByTestId("create-tab-preview"))
    expect(screen.queryByTestId("md-toolbar")).not.toBeInTheDocument()
    expect(screen.getByTestId("create-ai")).toBeInTheDocument()
  })

  it("applies bold formatting through the toolbar button", async () => {
    const user = userEvent.setup()
    renderPage()
    const textarea = screen.getByTestId("create-issue-description") as HTMLTextAreaElement
    await user.type(textarea, "hello")
    textarea.setSelectionRange(0, 5)
    await user.click(screen.getByTestId("md-bold"))
    expect(textarea.value).toBe("**hello**")
  })

  it("applies a template body into an empty description", async () => {
    const user = userEvent.setup()
    renderPage()
    await user.click(screen.getByTestId("create-templates"))
    await user.click(await screen.findByTestId("create-template-bug"))
    expect(screen.getByTestId("create-issue-description")).toHaveValue("create.templates.bugBody")
  })

  it("appends a template after existing text", async () => {
    const user = userEvent.setup()
    renderPage()
    const textarea = screen.getByTestId("create-issue-description")
    await user.type(textarea, "My notes")
    await user.click(screen.getByTestId("create-templates"))
    await user.click(await screen.findByTestId("create-template-task"))
    expect(textarea).toHaveValue("My notes\n\ncreate.templates.taskBody")
  })

  it("AI draft fills the description from the title", async () => {
    const user = userEvent.setup()
    mockComplete.mockResolvedValue("## Summary\n\nGenerated body.")
    renderPage()
    await user.type(screen.getByTestId("create-issue-title"), "Fix login")
    await user.click(screen.getByTestId("create-ai"))
    await user.click(await screen.findByTestId("create-ai-draft"))
    await waitFor(() =>
      expect(screen.getByTestId("create-issue-description")).toHaveValue(
        "## Summary\n\nGenerated body."
      )
    )
    expect(mockComplete).toHaveBeenCalled()
  })

  it("AI draft appends to a non-empty description", async () => {
    const user = userEvent.setup()
    mockComplete.mockResolvedValue("generated")
    renderPage()
    await user.type(screen.getByTestId("create-issue-title"), "Fix login")
    await user.type(screen.getByTestId("create-issue-description"), "existing")
    await user.click(screen.getByTestId("create-ai"))
    await user.click(await screen.findByTestId("create-ai-draft"))
    await waitFor(() =>
      expect(screen.getByTestId("create-issue-description")).toHaveValue("existing\n\ngenerated")
    )
  })

  it("AI improve replaces the description", async () => {
    const user = userEvent.setup()
    mockComplete.mockResolvedValue("## Better\n\nImproved.")
    renderPage()
    await user.type(screen.getByTestId("create-issue-description"), "it broke")
    await user.click(screen.getByTestId("create-ai"))
    await user.click(await screen.findByTestId("create-ai-improve"))
    await waitFor(() =>
      expect(screen.getByTestId("create-issue-description")).toHaveValue("## Better\n\nImproved.")
    )
  })

  it("AI suggest applies priority and matching labels into the submit payload", async () => {
    const user = userEvent.setup()
    mockComplete.mockResolvedValue('{"priority":"high","labels":["Bug","nope"]}')
    renderPage()
    await user.type(screen.getByTestId("create-issue-title"), "Crash on save")
    await user.click(screen.getByTestId("create-ai"))
    await user.click(await screen.findByTestId("create-ai-suggest"))
    await waitFor(() => expect(mockComplete).toHaveBeenCalled())
    await user.keyboard("{Escape}")
    await user.click(screen.getByTestId("create-issue-submit"))
    await waitFor(() =>
      expect(mockCreateIssue).toHaveBeenCalledWith(
        expect.objectContaining({ priority: "high", labelIds: ["l1"] })
      )
    )
  })

  it("toasts when no model client resolves", async () => {
    const user = userEvent.setup()
    mockBuildUtility.mockReturnValue(null)
    renderPage()
    await user.type(screen.getByTestId("create-issue-title"), "Fix login")
    await user.click(screen.getByTestId("create-ai"))
    await user.click(await screen.findByTestId("create-ai-draft"))
    await waitFor(() => expect(mockToastError).toHaveBeenCalledWith("create.ai.noModel"))
    expect(mockComplete).not.toHaveBeenCalled()
  })

  it("falls back to the headless client when no BYOK client resolves", async () => {
    const user = userEvent.setup()
    mockBuildUtility.mockReturnValue(null)
    mockBuildHeadless.mockReturnValue({ complete: (...a: unknown[]) => mockComplete(...a) })
    mockComplete.mockResolvedValue("body")
    renderPage()
    await user.type(screen.getByTestId("create-issue-title"), "Fix login")
    await user.click(screen.getByTestId("create-ai"))
    await user.click(await screen.findByTestId("create-ai-draft"))
    await waitFor(() => expect(mockComplete).toHaveBeenCalled())
  })

  it("Cmd+Enter submits the issue", async () => {
    const user = userEvent.setup()
    renderPage()
    const title = screen.getByTestId("create-issue-title")
    await user.type(title, "Quick create")
    fireEvent.keyDown(title, { key: "Enter", metaKey: true })
    await waitFor(() => expect(mockCreateIssue).toHaveBeenCalled())
  })

  it("restores a saved draft and toasts", async () => {
    localStorage.setItem(
      "issue-create-draft:v1:w1",
      JSON.stringify({ title: "Draft title", description: "Draft body", labelIds: ["l1", "gone"] })
    )
    renderPage()
    await waitFor(() => expect(screen.getByTestId("create-issue-title")).toHaveValue("Draft title"))
    expect(screen.getByTestId("create-issue-description")).toHaveValue("Draft body")
    expect(mockToastMessage).toHaveBeenCalledWith("create.draftRestored")
  })

  it("persists the draft as the user types", async () => {
    const user = userEvent.setup()
    renderPage()
    await user.type(screen.getByTestId("create-issue-title"), "Autosaved")
    await waitFor(() => {
      const raw = localStorage.getItem("issue-create-draft:v1:w1")
      expect(raw).toBeTruthy()
      expect(JSON.parse(raw as string).title).toBe("Autosaved")
    })
  })

  it("files the issue under the column it was reopened from", async () => {
    // The sheet stays mounted between opens; "+" on Todo must not reuse the
    // status the form was mounted with.
    const user = userEvent.setup()
    const props = baseProps({ issues: ISSUES, open: false })
    const { rerender } = render(<CreateIssuePage {...props} />)
    rerender(<CreateIssuePage {...props} open status="todo" />)
    await user.type(await screen.findByTestId("create-issue-title"), "Column work")
    await user.click(screen.getByTestId("create-issue-submit"))
    await waitFor(() =>
      expect(mockCreateIssue).toHaveBeenCalledWith(expect.objectContaining({ status: "todo" }))
    )
  })

  it("creates a sub-issue when reopened from Add sub-issue", async () => {
    const user = userEvent.setup()
    const props = baseProps({ issues: ISSUES, open: false })
    const { rerender } = render(<CreateIssuePage {...props} />)
    rerender(
      <CreateIssuePage
        {...props}
        open
        parent={{ id: "i1", identifier: "DEMO-1", issueProjectId: PROJECT.id }}
      />
    )
    await user.type(await screen.findByTestId("create-issue-title"), "Child work")
    await user.click(screen.getByTestId("create-issue-submit"))
    await waitFor(() =>
      expect(mockCreateIssue).toHaveBeenCalledWith(expect.objectContaining({ parentId: "i1" }))
    )
  })

  it("keeps the submitted form while the sheet closes, and starts clean next time", async () => {
    const user = userEvent.setup()
    const props = baseProps({ issues: ISSUES })
    const { rerender } = render(<CreateIssuePage {...props} />)
    await user.type(screen.getByTestId("create-issue-title"), "Shipped")
    await user.click(screen.getByTestId("create-issue-submit"))
    await waitFor(() => expect(props.onOpenChange).toHaveBeenCalledWith(false))
    // Still what was created while the exit animation plays — not a blank form.
    expect(screen.getByTestId("create-issue-title")).toHaveValue("Shipped")
    rerender(<CreateIssuePage {...props} open={false} />)
    rerender(<CreateIssuePage {...props} open />)
    expect(await screen.findByTestId("create-issue-title")).toHaveValue("")
  })

  it("keeps an abandoned form as the draft across a close", async () => {
    const user = userEvent.setup()
    const props = baseProps({ issues: ISSUES })
    const { rerender } = render(<CreateIssuePage {...props} />)
    await user.type(screen.getByTestId("create-issue-title"), "Half written")
    rerender(<CreateIssuePage {...props} open={false} />)
    rerender(<CreateIssuePage {...props} open />)
    expect(await screen.findByTestId("create-issue-title")).toHaveValue("Half written")
  })

  it("clears the draft after a successful submit", async () => {
    const user = userEvent.setup()
    renderPage()
    await user.type(screen.getByTestId("create-issue-title"), "To submit")
    await waitFor(() => expect(localStorage.getItem("issue-create-draft:v1:w1")).toBeTruthy())
    await user.click(screen.getByTestId("create-issue-submit"))
    await waitFor(() => expect(mockCreateIssue).toHaveBeenCalled())
    expect(localStorage.getItem("issue-create-draft:v1:w1")).toBeNull()
  })
})

describe("CreateIssuePage v3", () => {
  function renderPage(overrides: Partial<CreateIssuePageProps> = {}) {
    const props = baseProps({ issues: ISSUES, ...overrides })
    render(<CreateIssuePage {...props} />)
    return props
  }

  it("streams an AI draft into the description as deltas arrive", async () => {
    const user = userEvent.setup()
    mockBuildUtility.mockReturnValue({
      complete: (...a: unknown[]) => mockComplete(...a),
      stream: async function* () {
        yield "## Sum"
        yield "mary\n\nBody."
      },
    })
    renderPage()
    await user.type(screen.getByTestId("create-issue-title"), "Fix login")
    await user.click(screen.getByTestId("create-ai"))
    await user.click(await screen.findByTestId("create-ai-draft"))
    await waitFor(() =>
      expect(screen.getByTestId("create-issue-description")).toHaveValue("## Summary\n\nBody.")
    )
  })

  it("AI improve exposes an undo action restoring the previous draft", async () => {
    const user = userEvent.setup()
    mockComplete.mockResolvedValue("## Better version")
    renderPage()
    await user.type(screen.getByTestId("create-issue-description"), "original draft")
    await user.click(screen.getByTestId("create-ai"))
    await user.click(await screen.findByTestId("create-ai-improve"))
    await waitFor(() =>
      expect(screen.getByTestId("create-issue-description")).toHaveValue("## Better version")
    )
    const options = mockToastSuccess.mock.calls[0]?.[1] as
      { action?: { label: string; onClick: () => void } } | undefined
    expect(options?.action?.label).toBe("create.ai.undo")
    act(() => options?.action?.onClick())
    await waitFor(() =>
      expect(screen.getByTestId("create-issue-description")).toHaveValue("original draft")
    )
  })

  it("opens the # reference panel and inserts the identifier on click", async () => {
    const user = userEvent.setup()
    renderPage()
    const textarea = screen.getByTestId("create-issue-description")
    await user.type(textarea, "related to #DEM")
    const panel = await screen.findByTestId("issue-ref-panel")
    expect(panel).toBeInTheDocument()
    await user.click(screen.getByTestId("issue-ref-option-i1"))
    expect(textarea).toHaveValue("related to DEMO-1 ")
  })

  it("filters # references by title and inserts on Enter", async () => {
    const user = userEvent.setup()
    renderPage()
    const textarea = screen.getByTestId("create-issue-description")
    await user.type(textarea, "see #dark")
    await screen.findByTestId("issue-ref-panel")
    expect(screen.queryByTestId("issue-ref-option-i1")).not.toBeInTheDocument()
    expect(screen.getByTestId("issue-ref-option-i2")).toBeInTheDocument()
    await user.keyboard("{Enter}")
    expect(textarea).toHaveValue("see DEMO-2 ")
  })

  it("leaves the Enter that confirms an IME candidate to the IME", async () => {
    const user = userEvent.setup()
    renderPage()
    const textarea = screen.getByTestId("create-issue-description")
    await user.type(textarea, "see #dark")
    await screen.findByTestId("issue-ref-panel")
    fireEvent.keyDown(textarea, { key: "Enter", isComposing: true })
    expect(textarea).toHaveValue("see #dark")
    expect(screen.getByTestId("issue-ref-panel")).toBeInTheDocument()
  })

  it("Escape dismisses the # panel without closing the sheet", async () => {
    const user = userEvent.setup()
    renderPage()
    const textarea = screen.getByTestId("create-issue-description")
    await user.type(textarea, "x #D")
    await screen.findByTestId("issue-ref-panel")
    await user.keyboard("{Escape}")
    expect(screen.queryByTestId("issue-ref-panel")).not.toBeInTheDocument()
    expect(screen.getByTestId("create-page")).toBeInTheDocument()
  })

  it("keeps the # panel closed when there are no local issues to reference", async () => {
    const user = userEvent.setup()
    renderPage({ issues: [] })
    const textarea = screen.getByTestId("create-issue-description")
    await user.type(textarea, "tag #x")
    expect(screen.queryByTestId("issue-ref-panel")).not.toBeInTheDocument()
  })

  it("shows the markdown hint under the editor", () => {
    renderPage()
    expect(screen.getByText("create.markdownHint")).toBeInTheDocument()
  })
})

describe("CreateIssuePage polish", () => {
  function renderPage(overrides: Partial<CreateIssuePageProps> = {}) {
    const props = baseProps({ issues: ISSUES, ...overrides })
    render(<CreateIssuePage {...props} />)
    return props
  }

  it("assign-to-me fills a human assignee that lands in the payload", async () => {
    const user = userEvent.setup()
    renderPage()
    await user.click(screen.getByTestId("create-assign-me"))
    expect(screen.queryByTestId("create-assign-me")).not.toBeInTheDocument()
    await user.type(screen.getByTestId("create-issue-title"), "Mine")
    await user.click(screen.getByTestId("create-issue-submit"))
    await waitFor(() =>
      expect(mockCreateIssue).toHaveBeenCalledWith(
        expect.objectContaining({ assignee: expect.objectContaining({ kind: "human" }) })
      )
    )
  })

  it("due-date presets set a dueDate that lands in the payload", async () => {
    const user = userEvent.setup()
    renderPage()
    await user.click(screen.getByTestId("create-field-due"))
    await user.click(await screen.findByTestId("create-due-preset-1"))
    await user.keyboard("{Escape}")
    await user.type(screen.getByTestId("create-issue-title"), "Due soon")
    await user.click(screen.getByTestId("create-issue-submit"))
    await waitFor(() =>
      expect(mockCreateIssue).toHaveBeenCalledWith(
        expect.objectContaining({ dueDate: expect.any(Number) })
      )
    )
  })

  it("estimate presets set and toggle points", async () => {
    const user = userEvent.setup()
    renderPage()
    await user.click(screen.getByTestId("create-estimate-preset-5"))
    expect(screen.getByTestId("create-field-estimate")).toHaveValue(5)
    await user.click(screen.getByTestId("create-estimate-preset-5"))
    expect(screen.getByTestId("create-field-estimate")).toHaveValue(null)
  })

  it("label chips render the label color dot", async () => {
    const user = userEvent.setup()
    renderPage()
    await user.click(screen.getByTestId("create-field-labels"))
    await user.click(await screen.findByTestId("create-field-label-l1"))
    await user.keyboard("{Escape}")
    const chips = screen.getByTestId("create-label-chips")
    expect(chips.querySelector("span.inline-flex")).toHaveClass("rounded-pill")
    expect(chips.querySelector("[style*='#ef4444'], [style*='rgb(239, 68, 68)']")).not.toBeNull()
  })

  it("the description editor is a bordered, focusable container", () => {
    renderPage()
    const editor = screen.getByTestId("create-description-editor")
    expect(editor.className).toContain("rounded-md")
    expect(editor.className).toContain("focus-within:border-ring")
  })
})

describe("borderless inputs", () => {
  it("the page title input paints no dark input box behind the placeholder", () => {
    render(<CreateIssuePage {...baseProps({ issues: ISSUES })} />)
    const title = screen.getByTestId("create-issue-title")
    expect(title.className).toContain("dark:bg-transparent")
    expect(title.className).toContain("rounded-none")
    expect(screen.getByTestId("create-issue-description").className).toContain(
      "dark:bg-transparent"
    )
  })
})

describe("CreateIssuePage v4 — deeper AI", () => {
  function renderPage(overrides: Partial<CreateIssuePageProps> = {}) {
    const props = baseProps({ issues: ISSUES, ...overrides })
    render(<CreateIssuePage {...props} />)
    return props
  }

  it("suggests a title from the description with an undo action", async () => {
    const user = userEvent.setup()
    mockComplete.mockResolvedValue("Fix the login redirect loop.")
    renderPage()
    await user.type(screen.getByTestId("create-issue-description"), "it loops")
    await user.click(screen.getByTestId("create-ai"))
    await user.click(await screen.findByTestId("create-ai-title"))
    await waitFor(() =>
      expect(screen.getByTestId("create-issue-title")).toHaveValue("Fix the login redirect loop")
    )
  })

  it("keeps the title action disabled until a description exists", async () => {
    const user = userEvent.setup()
    renderPage()
    await user.click(screen.getByTestId("create-ai"))
    expect(await screen.findByTestId("create-ai-title")).toHaveAttribute("aria-disabled", "true")
  })

  it("applies suggested relations and surfaces duplicates as a dismissible strip", async () => {
    const user = userEvent.setup()
    mockComplete.mockResolvedValue(
      `{"parent":"${ISSUES[0].identifier}","blockedBy":["${ISSUES[1].identifier}"],"duplicates":["${ISSUES[2].identifier}"]}`
    )
    renderPage()
    await user.type(screen.getByTestId("create-issue-title"), "Same thing again")
    await user.click(screen.getByTestId("create-ai"))
    await user.click(await screen.findByTestId("create-ai-relations"))
    await waitFor(() =>
      expect(screen.getByTestId("create-field-parent")).toHaveTextContent(ISSUES[0].identifier)
    )
    expect(screen.getByTestId(`create-blockedby-chip-${ISSUES[1].sourceId}`)).toBeInTheDocument()
    const dup = screen.getByTestId("create-ai-duplicates")
    expect(dup).toHaveTextContent(ISSUES[2].identifier)
    await user.click(screen.getByTestId("create-duplicates-dismiss"))
    expect(screen.queryByTestId("create-ai-duplicates")).not.toBeInTheDocument()
    // Relations land in the submit payload.
    await user.click(screen.getByTestId("create-issue-submit"))
    await waitFor(() =>
      expect(mockCreateIssue).toHaveBeenCalledWith(
        expect.objectContaining({
          parentId: ISSUES[0].sourceId,
          blockedBy: [ISSUES[1].sourceId],
        })
      )
    )
  })

  it("disables relations when there are no local issues to link", async () => {
    const user = userEvent.setup()
    renderPage({ issues: [] })
    await user.click(screen.getByTestId("create-ai"))
    expect(await screen.findByTestId("create-ai-relations")).toHaveAttribute(
      "aria-disabled",
      "true"
    )
  })

  it("applies a suggested estimate into the payload", async () => {
    const user = userEvent.setup()
    mockComplete.mockResolvedValue('{"priority":null,"labels":[],"estimate":8}')
    renderPage()
    await user.type(screen.getByTestId("create-issue-title"), "Big refactor")
    await user.click(screen.getByTestId("create-ai"))
    await user.click(await screen.findByTestId("create-ai-suggest"))
    await waitFor(() => expect(screen.getByTestId("create-field-estimate")).toHaveValue(8))
    await user.keyboard("{Escape}")
    await user.click(screen.getByTestId("create-issue-submit"))
    await waitFor(() =>
      expect(mockCreateIssue).toHaveBeenCalledWith(expect.objectContaining({ estimate: 8 }))
    )
  })
})

describe("the workspace a form belongs to", () => {
  it("saves what was still waiting to be saved into the workspace it was typed in", async () => {
    const props = baseProps({ issues: ISSUES })
    const { rerender } = render(<CreateIssuePage {...props} />)
    fireEvent.change(screen.getByTestId("create-issue-title"), { target: { value: "For w1" } })
    rerender(<CreateIssuePage {...props} projectId="w2" />)
    expect(JSON.parse(localStorage.getItem("issue-create-draft:v1:w1")!)).toMatchObject({
      title: "For w1",
    })
    expect(screen.getByTestId("create-issue-title")).toHaveValue("")
    await act(() => new Promise((resolve) => setTimeout(resolve, 450)))
    expect(localStorage.getItem("issue-create-draft:v1:w2")).toBeNull()
  })

  it("opens nothing on the next board when a create finishes after the switch", async () => {
    let finish!: (issue: { id: string }) => void
    mockCreateIssue.mockReturnValue(new Promise((resolve) => (finish = resolve)))
    const props = baseProps({ issues: ISSUES, onCreated: jest.fn() })
    const { rerender } = render(<CreateIssuePage {...props} />)
    fireEvent.change(screen.getByTestId("create-issue-title"), { target: { value: "For w1" } })
    fireEvent.click(screen.getByTestId("create-issue-submit"))
    rerender(<CreateIssuePage {...props} projectId="w2" />)
    await act(async () => finish({ id: "iss_1" }))
    expect(mockCreateIssue).toHaveBeenCalledWith(expect.objectContaining({ projectId: "w1" }))
    expect(props.onCreated).not.toHaveBeenCalled()
    expect(props.onOpenChange).not.toHaveBeenCalled()
    expect(localStorage.getItem("issue-create-draft:v1:w1")).toBeNull()
  })
})

describe("a generated text that comes back late", () => {
  let reply!: (text: string) => void
  beforeEach(() => {
    mockComplete.mockReturnValue(new Promise((resolve) => (reply = resolve)))
  })

  async function ask(intent: string, fields: { title?: string; description?: string }) {
    const user = userEvent.setup()
    if (fields.title) {
      fireEvent.change(screen.getByTestId("create-issue-title"), {
        target: { value: fields.title },
      })
    }
    if (fields.description) type(fields.description)
    await user.click(screen.getByTestId("create-ai"))
    await user.click(await screen.findByTestId(`create-ai-${intent}`))
    await waitFor(() => expect(mockComplete).toHaveBeenCalled())
  }
  const type = (value: string) =>
    fireEvent.change(screen.getByTestId("create-issue-description"), { target: { value } })

  it("is offered beside text typed meanwhile, and adopting it can be undone", async () => {
    render(<CreateIssuePage {...baseProps({ issues: ISSUES })} />)
    await ask("improve", { description: "it broke" })
    type("it broke, and here is how")
    await act(async () => reply("## Better"))
    expect(screen.getByTestId("create-issue-description")).toHaveValue("it broke, and here is how")
    expect(screen.getByTestId("create-ai-suggestion")).toHaveTextContent("## Better")

    fireEvent.click(screen.getByTestId("create-ai-suggestion-adopt"))
    expect(screen.getByTestId("create-issue-description")).toHaveValue("## Better")
    expect(screen.queryByTestId("create-ai-suggestion")).not.toBeInTheDocument()
    const [, options] = mockToastSuccess.mock.calls.at(-1)!
    act(() => options.action.onClick())
    expect(screen.getByTestId("create-issue-description")).toHaveValue("it broke, and here is how")
  })

  it("adds a drafted description to notes started meanwhile", async () => {
    render(<CreateIssuePage {...baseProps({ issues: ISSUES })} />)
    await ask("draft", { title: "Fix login" })
    type("My notes")
    await act(async () => reply("Generated"))
    fireEvent.click(screen.getByTestId("create-ai-suggestion-adopt"))
    expect(screen.getByTestId("create-issue-description")).toHaveValue("My notes\n\nGenerated")
  })

  it("keeps a priority picked meanwhile", async () => {
    render(<CreateIssuePage {...baseProps({ issues: ISSUES })} />)
    await ask("suggest", { title: "Crash" })
    fireEvent.change(screen.getByTestId("create-field-estimate"), { target: { value: "3" } })
    await act(async () => reply('{"priority":null,"labels":["Bug"],"estimate":8}'))
    expect(screen.getByTestId("create-field-estimate")).toHaveValue(3)
  })

  it("is dropped with the draft it was for", async () => {
    const props = baseProps({ issues: ISSUES })
    const { rerender } = render(<CreateIssuePage {...props} />)
    await ask("improve", { description: "it broke" })
    rerender(<CreateIssuePage {...props} open={false} />)
    rerender(<CreateIssuePage {...props} />)
    await act(async () => reply("## Better"))
    expect(screen.getByTestId("create-issue-description")).toHaveValue("it broke")
    expect(screen.queryByTestId("create-ai-suggestion")).not.toBeInTheDocument()
    expect(screen.getByTestId("create-ai")).toBeEnabled()
    expect(mockToastSuccess).not.toHaveBeenCalled()
  })
})

describe("the cycle of a new issue", () => {
  const MILESTONE: IssueCycle = {
    ...CYCLES[0]!,
    id: "ms2",
    name: "v2",
    kind: "milestone",
    issueProjectId: "p2",
  }

  it("is only one the chosen container can take", async () => {
    render(
      <CreateIssuePage
        {...baseProps({
          issues: ISSUES,
          projects: [PROJECT, { ...PROJECT, id: "p2", key: "VEN", name: "Venus" }],
          cycles: [...CYCLES, MILESTONE],
          cycleId: "ms2",
        })}
      />
    )
    expect(screen.getByTestId("create-field-cycle")).toHaveTextContent("planning.noCycle")
    fireEvent.change(screen.getByTestId("create-issue-title"), { target: { value: "New" } })
    fireEvent.click(screen.getByTestId("create-issue-submit"))
    await waitFor(() => expect(mockCreateIssue).toHaveBeenCalled())
    expect(mockCreateIssue.mock.calls[0]![0]).toMatchObject({ issueProjectId: "p1" })
    expect(mockCreateIssue.mock.calls[0]![0]).not.toHaveProperty("cycleId")
  })
})
