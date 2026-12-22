/**
 * @jest-environment jsdom
 */

import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { replaceCollabWorkspaces } from "@/lib/db/collab-workspace-mirror"
import { putWorkspaceMembership } from "@/lib/db/identity"
import { fireEvent, render, screen } from "@testing-library/react"

import enCaps from "@/i18n/messages/en/collabCapabilities.json"
import zhCaps from "@/i18n/messages/zh-CN/collabCapabilities.json"
import enWorkspace from "@/i18n/messages/en/workspace.json"
import zhWorkspace from "@/i18n/messages/zh-CN/workspace.json"
import {
  COLLAB_ACTIONS,
  COLLAB_FEATURE_KEYS,
  COLLAB_FEATURE_REASONS,
  COLLAB_FEATURE_STATES,
  parseOrgCapabilities,
} from "@/lib/collab/capabilities"

jest.mock("next-intl", () => ({
  useTranslations: (namespace: string) => (key: string, values?: Record<string, unknown>) =>
    `${namespace}.${key}${values ? `:${Object.values(values).join(",")}` : ""}`,
  useFormatter: () => ({
    dateTime: (date: Date) => String(date.getTime()),
    relativeTime: (date: Date, now: Date) =>
      `${Math.round((now.getTime() - date.getTime()) / 60_000)}m-ago`,
  }),
  useNow: () => new Date(10 * 60_000),
}))

const mockGrants = jest.fn()
jest.mock("@/hooks/connectivity/use-host-admin-reach", () => ({
  useHostAdminReachForCommand: () => ({ available: true }),
}))
jest.mock("@/lib/devices/workspace-grants", () => ({
  ...jest.requireActual("@/lib/devices/workspace-grants"),
  listWorkspaceGrants: (...args: unknown[]) => mockGrants(...args),
}))
let view: Record<string, unknown> = { status: "loading" }
const refresh = jest.fn()
jest.mock("@/hooks/collab/use-org-capabilities", () => ({
  useOrgCapabilities: (workspaceId: string | null) => ({ ...view, workspaceId, refresh }),
}))

jest.mock("@/hooks/collab/use-current-collab-org", () => ({
  useCurrentCollabOrgId: () => "org_a",
}))
const mockIsHostTrusted = jest.fn(async (_path: string) => true)
jest.mock("@/lib/workspace/host-trust", () => ({
  isHostTrusted: (path: string) => mockIsHostTrusted(path),
  onHostTrustChange: () => () => undefined,
  hostTrustVersion: () => 0,
}))

import { WorkspaceAccessSummary } from "./workspace-access-summary"

function readyView() {
  return {
    status: "ready",
    capabilities: parseOrgCapabilities(
      {
        schemaVersion: 1,
        orgId: "org_a",
        workspaceId: "ws_1",
        standing: { orgRole: "admin", workspaceRole: "maintainer", via: "org-admin", guest: false },
        actions: ["workspace.read", "org.members.manage"],
        features: [
          { key: "shared-chat", state: "available", reason: null, policyRevision: 1 },
          {
            key: "shared-chat-execution",
            state: "existing-only",
            reason: "feature_paused",
            policyRevision: 3,
          },
        ],
        evaluatedAt: 1,
      },
      { orgId: "org_a", workspaceId: "ws_1" }
    ),
    confirmedAt: 7 * 60_000,
    refreshError: null as string | null,
  }
}

beforeEach(() => {
  view = { status: "loading" }
  refresh.mockReset()
})

describe("WorkspaceAccessSummary", () => {
  const restore = setupDbTestFixture({ seeded: false })
  it("renders nothing without a workspace or without a collaboration plane", () => {
    const { container, rerender } = render(<WorkspaceAccessSummary workspaceId={null} />)
    expect(container).toBeEmptyDOMElement()

    view = { status: "unavailable", reason: "not-configured" }
    rerender(<WorkspaceAccessSummary workspaceId="ws_1" />)
    expect(container).toBeEmptyDOMElement()
  })

  it("explains actions, the direct seat and the local workspace grants on demand", async () => {
    const { useProjectStore } = await import("@/stores/project/project-store")
    useProjectStore.setState({
      projects: [
        {
          id: "ws_1",
          roots: [
            { id: "r_docs", label: "Documentation", path: "/projects/docs", isPrimary: true },
            { id: "r_examples", label: "Examples", path: "/projects/examples" },
          ],
          name: "Docs",
          capabilityOverlay: { skill: { demo: false } },
        } as never,
      ],
    })
    view = readyView()
    await restore()
    await putWorkspaceMembership({
      workspaceId: "ws_1",
      orgId: "org_a",
      userId: "usr_a",
      role: "maintainer",
      expiresAt: 1234567,
    })
    await putWorkspaceMembership({
      workspaceId: "ws_1",
      orgId: "org_b",
      userId: "usr_a",
      role: "maintainer",
      expiresAt: 9876543,
    })
    mockGrants.mockResolvedValue([
      {
        id: "g1",
        deviceId: "phone",
        workspaceId: "r_docs",
        capability: "files.read",
        expiresAt: 900,
      },
      {
        id: "g2",
        deviceId: "phone",
        workspaceId: "r_docs",
        capability: "files.write",
        expiresAt: 500,
      },
      {
        id: "g3",
        deviceId: "gone",
        workspaceId: "r_docs",
        capability: "files.read",
        revokedAt: 200,
      },
      { id: "g4", deviceId: "other", workspaceId: "ws_1", capability: "files.write" },
      { id: "g5", deviceId: "old", workspaceId: "r_docs", capability: "sessions.read" },
      {
        id: "g6",
        deviceId: "history",
        workspaceId: "r_examples",
        capability: "sessions.read",
        historyScope: "workspace-text-v1",
      },
    ])
    const { unmount } = render(
      <WorkspaceAccessSummary
        workspaceId="ws_1"
        deps={{ resolveContext: async () => ({ userId: "usr_a", orgId: "org_a" }) as never }}
      />
    )
    try {
      expect(mockGrants).not.toHaveBeenCalled()
      fireEvent.click(screen.getByRole("button", { name: "workspace.access.inspect" }))
      expect(await screen.findByText(/workspace.access.seatEnd:1234567/)).toBeVisible()
      expect(screen.queryByText(/workspace.access.seatEnd:9876543/)).toBeNull()
      expect(await screen.findByText(/workspace.access.grantEnd:900000/)).toBeVisible()
      expect(
        screen.getByText(/workspace.access.notGranted:collabCapabilities.action.workspace.write/)
      ).toBeVisible()
      expect(screen.getByText(/workspace.access.overrideOff:.*demo/)).toBeVisible()
      expect(screen.getAllByRole("link", { name: "phone" })[0]).toHaveAttribute(
        "href",
        "/devices?device=device%3Aphone&deviceSection=access"
      )
      expect(screen.queryByText("gone")).toBeNull()
      expect(screen.queryByText("other")).toBeNull()
      expect(screen.getAllByRole("link", { name: "phone" })[0].closest("li")).toHaveTextContent(
        "Documentation"
      )
      expect(screen.getByRole("link", { name: "history" }).closest("li")).toHaveTextContent(
        "Examples"
      )
      expect(screen.getByText(/devices.access.workspaceGrants.expired/)).toBeVisible()
      expect(screen.getByText(/devices.access.workspaceGrants.dormant/)).toBeVisible()
      expect(screen.getByRole("link", { name: "history" }).closest("li")).toHaveTextContent(
        "workspace.access.grantCurrent"
      )
    } finally {
      unmount()
      useProjectStore.setState({ projects: [] })
    }
  })
  it("shows a loading state while the server is asked", () => {
    render(<WorkspaceAccessSummary workspaceId="ws_1" />)
    expect(screen.getByTestId("workspace-access-loading")).toHaveAttribute("aria-busy", "true")
  })

  it("names both roles, the org-admin route, the granted actions in contract order, and every feature", () => {
    view = readyView()
    render(<WorkspaceAccessSummary workspaceId="ws_1" />)

    expect(screen.getByTestId("workspace-access-org-role")).toHaveTextContent(
      "account.identity.roleName.admin"
    )
    expect(screen.getByTestId("workspace-access-workspace-role")).toHaveTextContent(
      "workspace.members.role.maintainer"
    )
    expect(screen.getByTestId("workspace-access-workspace-role")).toHaveTextContent(
      "workspace.access.viaOrgAdmin"
    )
    const actions = screen.getByTestId("workspace-access-actions").textContent ?? ""
    expect(actions.indexOf("org.members.manage")).toBeLessThan(actions.indexOf("workspace.read"))

    for (const key of COLLAB_FEATURE_KEYS) {
      expect(screen.getByTestId(`workspace-access-feature-${key}`)).toBeInTheDocument()
    }
    const paused = screen.getByTestId("workspace-access-feature-shared-chat-execution")
    expect(paused).toHaveAttribute("data-state", "existing-only")
    expect(paused).toHaveTextContent("collabCapabilities.reason.feature_paused")
    // An available feature carries no reason line.
    expect(screen.getByTestId("workspace-access-feature-shared-chat")).not.toHaveTextContent(
      "collabCapabilities.reason"
    )
  })

  it("says when the server last confirmed the answer, and nothing stale while rechecks succeed (F07)", () => {
    view = readyView()
    render(<WorkspaceAccessSummary workspaceId="ws_1" />)
    expect(screen.getByTestId("workspace-access-confirmed")).toHaveTextContent("3m-ago")
    expect(screen.queryByTestId("workspace-access-stale")).not.toBeInTheDocument()
  })

  it("marks a kept answer stale when the latest recheck failed (F07)", () => {
    view = { ...readyView(), refreshError: "offline" }
    render(<WorkspaceAccessSummary workspaceId="ws_1" />)
    const stale = screen.getByTestId("workspace-access-stale")
    expect(stale).toHaveAttribute("role", "status")
    expect(stale).toHaveTextContent("workspace.access.stale:offline,3m-ago")
    // The answer itself stays readable underneath.
    expect(screen.getByTestId("workspace-access-org-role")).toHaveTextContent(
      "account.identity.roleName.admin"
    )
  })

  it("says a guest is a guest when they hold no org role", () => {
    const ready = readyView()
    ready.capabilities = {
      ...ready.capabilities,
      standing: { orgRole: null, workspaceRole: "member", via: "membership", guest: true },
      actions: new Set(),
    }
    view = ready
    render(<WorkspaceAccessSummary workspaceId="ws_1" />)
    expect(screen.getByTestId("workspace-access-org-role")).toHaveTextContent(
      "workspace.access.guest"
    )
    expect(screen.getByTestId("workspace-access-no-actions")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "workspace.access.inspect" }))
    expect(
      screen.getByText(
        /workspace.access.notGranted:collabCapabilities.action.credential.use,.*workspace.access.guest.*workspace.access.requirements.internalWrite/
      )
    ).toBeVisible()
    expect(
      screen.getByText(
        /workspace.access.notGranted:collabCapabilities.action.org.admins.manage,.*workspace.access.requirements.owner/
      )
    ).toBeVisible()
  })

  it.each([
    [{ status: "hidden" }, "workspace-access-hidden", "unavailable.hidden"],
    [
      { status: "unavailable", reason: "not-signed-in" },
      "workspace-access-unavailable",
      "unavailable.not-signed-in",
    ],
    [{ status: "error", message: "boom" }, "workspace-access-error", "unavailable.error:boom"],
  ])("explains the %o state", (next, testId, key) => {
    view = next
    render(<WorkspaceAccessSummary workspaceId="ws_1" />)
    expect(screen.getByTestId(testId)).toHaveTextContent(`workspace.access.${key}`)
  })

  it("refreshes on request", () => {
    view = readyView()
    render(<WorkspaceAccessSummary workspaceId="ws_1" />)
    fireEvent.click(screen.getByTestId("workspace-access-refresh"))
    expect(refresh).toHaveBeenCalled()
  })

  it("explains cross-layer active limits from folder trust, archive and paired client mode (F07)", async () => {
    const { useProjectStore } = await import("@/stores/project/project-store")
    const { setRuntimeSnapshot, __resetRuntimeSnapshotForTesting } =
      await import("@/lib/runtime/runtime-snapshot-store")
    useProjectStore.setState({
      projects: [{ id: "ws_1", name: "Vault", roots: [], isArchived: true } as never],
    })
    setRuntimeSnapshot({
      target: { id: "host-1", kind: "companion", platform: "web", hostKind: "desktop" },
      vaultState: "unlocked",
      connectionState: "online",
    })
    try {
      view = readyView()
      const { unmount } = render(
        <WorkspaceAccessSummary workspaceId="ws_1" folderTrustOverride="restricted" />
      )
      expect(screen.getByTestId("workspace-access-effective-limits")).toBeInTheDocument()
      expect(screen.getByTestId("workspace-access-limit-workspace_archived")).toHaveTextContent(
        "workspace.access.effectiveLimits.workspace_archived"
      )
      expect(screen.getByTestId("workspace-access-limit-folder_untrusted")).toHaveTextContent(
        "workspace.access.effectiveLimits.folder_untrusted"
      )
      expect(
        screen.getByTestId("workspace-access-limit-paired_client_host_managed")
      ).toHaveTextContent("workspace.access.effectiveLimits.paired_client_host_managed")
      unmount()
    } finally {
      __resetRuntimeSnapshotForTesting()
      useProjectStore.setState({ projects: [] })
    }
  })

  it("still renders cross-layer limits when collaboration is not-configured (F07)", () => {
    view = { status: "unavailable", reason: "not-configured" }
    render(<WorkspaceAccessSummary workspaceId="ws_1" folderTrustOverride="restricted" />)
    expect(screen.getByTestId("workspace-access-effective-limits")).toBeInTheDocument()
    expect(screen.getByTestId("workspace-access-limit-folder_untrusted")).toBeInTheDocument()
  })

  it("rechecks Host folder trust alongside collaboration capabilities when Refresh is clicked (F07)", async () => {
    mockIsHostTrusted.mockReset().mockResolvedValue(false)
    const { useProjectStore } = await import("@/stores/project/project-store")
    useProjectStore.setState({
      projects: [
        {
          id: "ws_1",
          name: "Repo",
          roots: [{ id: "r1", path: "/srv/repo", isPrimary: true }],
        } as never,
      ],
    })
    try {
      view = readyView()
      const { unmount } = render(<WorkspaceAccessSummary workspaceId="ws_1" />)
      await Promise.resolve()
      const callsBefore = mockIsHostTrusted.mock.calls.length
      fireEvent.click(screen.getByTestId("workspace-access-refresh"))
      await Promise.resolve()
      expect(refresh).toHaveBeenCalled()
      expect(mockIsHostTrusted.mock.calls.length).toBeGreaterThan(callsBefore)
      unmount()
    } finally {
      mockIsHostTrusted.mockReset().mockResolvedValue(true)
      useProjectStore.setState({ projects: [] })
    }
  })
})

describe("collabCapabilities catalogue", () => {
  type Catalogue = {
    feature: Record<string, string>
    state: Record<string, string>
    reason: Record<string, string>
    action: Record<string, unknown>
  }
  const catalogues: Record<string, Catalogue> = {
    en: enCaps as Catalogue,
    "zh-CN": zhCaps as Catalogue,
  }

  it.each(Object.keys(catalogues))("%s labels every contract entry", (locale) => {
    const catalogue = catalogues[locale]!
    expect(COLLAB_FEATURE_KEYS.filter((key) => !catalogue.feature[key])).toEqual([])
    expect(COLLAB_FEATURE_STATES.filter((key) => !catalogue.state[key])).toEqual([])
    expect(COLLAB_FEATURE_REASONS.filter((key) => !catalogue.reason[key])).toEqual([])
    for (const action of COLLAB_ACTIONS) {
      expect(catalogue.action).toHaveProperty(action, expect.stringMatching(/\S/))
    }
  })

  it("has the same access-card keys in both locales", () => {
    const keys = (value: unknown, prefix = ""): string[] =>
      typeof value === "object" && value !== null
        ? Object.entries(value).flatMap(([key, child]) => keys(child, `${prefix}${key}.`))
        : [prefix]
    const en = (enWorkspace as { access: unknown }).access
    const zh = (zhWorkspace as { access: unknown }).access
    expect(keys(zh).sort()).toEqual(keys(en).sort())
  })

  it("reads the shared workspace's state from the mirror, with or without a local row (F07/F30, M07)", async () => {
    await replaceCollabWorkspaces("org_a", [
      {
        id: "ws-shared-retired",
        orgId: "org_a",
        name: "Old",
        createdAt: 1,
        updatedAt: 1,
        fetchedAt: 1,
        state: "retired",
      },
    ])
    view = { status: "unavailable", reason: "not-configured" }
    render(
      <WorkspaceAccessSummary workspaceId="ws-shared-retired" folderTrustOverride="no-folders" />
    )
    expect(await screen.findByTestId("workspace-access-limit-workspace_retired")).toHaveTextContent(
      "workspace.access.effectiveLimits.workspace_retired"
    )
    expect(screen.getByTestId("workspace-access-verdict")).toHaveTextContent(
      "workspace.access.verdict.blocked"
    )
  })
})
