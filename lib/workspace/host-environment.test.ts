const paired = jest.fn(() => true)
jest.mock("@/lib/workspace/project-writes", () => ({ isPairedWorkspaceClient: () => paired() }))
const call = jest.fn(async (_command: string, _args: Record<string, unknown>) => ({}))
const approve = jest.fn((_command: string, operation: () => Promise<unknown>) => operation())
jest.mock("@/lib/task-workspace/user-action", () => ({
  approvalAwareTransport: {
    call: (command: string, args: Record<string, unknown>) => call(command, args),
  },
  runWorkspaceUserAction: (command: string, operation: () => Promise<unknown>) =>
    approve(command, operation),
}))
const environment = jest.fn(async (): Promise<unknown> => undefined)
jest.mock("@/lib/workspace/project-transfer", () => ({
  ...jest.requireActual("@/lib/workspace/project-transfer"),
  transferredEnvironment: () => environment(),
}))

import { DEFAULT_PROJECT_ID } from "@/lib/db/project-defaults"
import { useProjectStore } from "@/stores/project/project-store"

import { trackHostEnvironment } from "./host-environment"

const project = (id: string) => ({
  id,
  name: "App",
  roots: [{ id: "r", path: "/srv/app", isPrimary: true }],
})
const hostProcess = {
  id: "env-1",
  name: "Tools",
  runtime: { source: { kind: "auto" }, hostProcess: true, updatedAt: 1 },
}
const undo = jest.fn(async () => {})

beforeEach(() => {
  jest.clearAllMocks()
  paired.mockReturnValue(true)
  environment.mockResolvedValue(undefined)
  useProjectStore.setState({ projects: [project("p1"), project(DEFAULT_PROJECT_ID)] as never })
})
afterAll(() => useProjectStore.setState({ projects: [] }))

/** One edit that changes what the workspace's work runs in from `before` to `after`. */
async function edit(before: unknown, after: unknown, projectId = "p1") {
  environment.mockResolvedValue(before)
  const tellHost = await trackHostEnvironment(projectId)
  environment.mockResolvedValue(after)
  await tellHost(undo)
}

describe("trackHostEnvironment", () => {
  it("sends the Host a changed setting, with the owner's approval", async () => {
    await edit(undefined, hostProcess)
    expect(approve).toHaveBeenCalledWith("project_mutate", expect.any(Function))
    expect(call).toHaveBeenCalledWith("project_mutate", {
      operation: "upsert",
      operationId: expect.stringMatching(/^environment:/),
      project: {
        id: "p1",
        name: "App",
        roots: [{ path: "/srv/app", isPrimary: true }],
        environment: hostProcess,
      },
    })
    expect(undo).not.toHaveBeenCalled()
  })

  it("says when nothing asks for it any more", async () => {
    await edit(hostProcess, undefined)
    expect(call.mock.calls[0]![1]).toMatchObject({ project: { environment: null } })
  })

  it("asks nobody when the edit changed nothing the Host acts on", async () => {
    await edit(hostProcess, { ...hostProcess })
    await edit(undefined, undefined)
    expect(approve).not.toHaveBeenCalled()
  })

  it("puts the edit back when the Host refuses it", async () => {
    call.mockRejectedValueOnce(new Error("not approved"))
    await expect(edit(undefined, hostProcess)).rejects.toThrow("not approved")
    expect(undo).toHaveBeenCalledTimes(1)
  })

  it("stays on this device where it is its own Host, and for the Default workspace", async () => {
    await edit(undefined, hostProcess, DEFAULT_PROJECT_ID)
    paired.mockReturnValue(false)
    await edit(undefined, hostProcess)
    expect(call).not.toHaveBeenCalled()
  })
})
