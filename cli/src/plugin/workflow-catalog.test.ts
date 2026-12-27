import { createHash } from "node:crypto"
import { chmod, link, mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { loadWorkflowCatalog } from "./workflow-catalog"
import { selectWorkflowWorkspace, workflowChoices } from "@/lib/task-workspace/workflow-selection"
import { connectWorkflowWorkspace } from "./workflow-transport"

jest.mock("@/lib/db/sessions", () => {
  const sessions = new Map<string, object>()
  return {
    getSession: async (id: string) => sessions.get(id) ?? {},
    updateSession: async (id: string, patch: object) => sessions.set(id, patch),
  }
})
jest.mock("./workflow-transport", () => ({ connectWorkflowWorkspace: jest.fn() }))
jest.mock("@/lib/task-workspace/remote-workflow", () => ({
  remoteWorkflowSession: (id: string) =>
    jest.mocked(connectWorkflowWorkspace).mock.calls.some(([, input]) => input.sessionId === id)
      ? { providerId: "external", propose: true }
      : undefined,
}))

const profile = {
  id: "id",
  pluginId: "external",
  label: "Demo",
  spaceId: "123",
  runId: "r",
  workflowId: "w",
  root: "/private",
  path: "a.json",
  headOid: "0".repeat(40),
  sha256: "0".repeat(64),
  expiresAt: Date.now() + 90000,
  propose: true,
}
it("only exposes non-secret metadata from an owner-only catalog and rejects aliases and duplicate ids", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "catalog-"))
  const file = path.join(home, "workflow-workspaces.json")
  const signal = new AbortController()
  try {
    await loadWorkflowCatalog(home, signal.signal)
    expect(workflowChoices()).toEqual([])
    await writeFile(file, JSON.stringify([profile]), { mode: 0o600 })
    await chmod(file, 0o644)
    await expect(loadWorkflowCatalog(home, signal.signal)).rejects.toThrow()
    await chmod(file, 0o600)
    for (const entries of [[profile, profile], [{ ...profile, options: { token: "private" } }]]) {
      await writeFile(file, JSON.stringify(entries))
      await expect(loadWorkflowCatalog(home, signal.signal)).rejects.toThrow()
    }
    await rm(file)
    await symlink(path.join(home, "absent"), file)
    await expect(loadWorkflowCatalog(home, signal.signal)).rejects.toThrow()
    await rm(file)
    await writeFile(file, JSON.stringify([profile]), { mode: 0o600 })
    await loadWorkflowCatalog(home, signal.signal)
    expect(workflowChoices()).toEqual([
      { id: "id", providerId: "external", label: "Demo", propose: true },
    ])
  } finally {
    signal.abort()
    await rm(home, { recursive: true, force: true })
  }
  expect(workflowChoices()).toEqual([])
})

it("scopes a renewed profile to its original session and preserves the original pin", async () => {
  const { recoveryChoices } = await import("./workflow-catalog")
  const home = await mkdtemp(path.join(os.tmpdir(), "catalog-"))
  const file = path.join(home, "workflow-workspaces.json")
  const entry = { ...profile, coordinationDirectory: ".private" }
  const load = async (data: object) => {
    const controller = new AbortController()
    await writeFile(file, JSON.stringify([data]), { mode: 0o600 })
    await loadWorkflowCatalog(home, controller.signal)
    return controller
  }
  const now = jest.spyOn(Date, "now")
  try {
    const first = await load(entry)
    const pin = recoveryChoices("one").get("id")
    expect(pin).toBeDefined()
    first.abort()
    now.mockReturnValue(entry.expiresAt + 1)
    const expired = await load(entry)
    expect(workflowChoices()).toEqual([])
    expired.abort()
    const renewed = await load({
      ...entry,
      renewal: { sessionId: "one", expiresAt: entry.expiresAt + 60000 },
    })
    expect(recoveryChoices("one").get("id")).toBe(pin)
    expect(recoveryChoices("another").size).toBe(0)
    renewed.abort()
  } finally {
    now.mockRestore()
    await rm(home, { recursive: true, force: true })
  }
})

it("loads profiles on Windows, where POSIX owner and mode bits carry no meaning", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "catalog-"))
  const file = path.join(home, "workflow-workspaces.json")
  const signal = new AbortController()
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!
  // What Windows reports for any regular file: group/world bits set.
  await writeFile(file, JSON.stringify([profile]))
  await chmod(file, 0o666)
  Object.defineProperty(process, "platform", { ...platform, value: "win32" })
  try {
    await loadWorkflowCatalog(home, signal.signal)
    expect(workflowChoices()).toEqual([
      { id: "id", providerId: "external", label: "Demo", propose: true },
    ])
  } finally {
    Object.defineProperty(process, "platform", platform)
    signal.abort()
    await rm(home, { recursive: true, force: true })
  }
  // Everywhere else the same file is still refused.
  const posixHome = await mkdtemp(path.join(os.tmpdir(), "catalog-"))
  try {
    await writeFile(path.join(posixHome, "workflow-workspaces.json"), JSON.stringify([profile]))
    await chmod(path.join(posixHome, "workflow-workspaces.json"), 0o666)
    await expect(loadWorkflowCatalog(posixHome, new AbortController().signal)).rejects.toThrow(
      "Workflow profiles require a private owner file"
    )
  } finally {
    await rm(posixHome, { recursive: true, force: true })
  }
})
it("pins guarded profiles separately and refuses uncoordinated opt-in", async () => {
  const { recoveryChoices } = await import("./workflow-catalog")
  const home = await mkdtemp(path.join(os.tmpdir(), "catalog-"))
  const file = path.join(home, "workflow-workspaces.json")
  const load = async (entry: object) => {
    await writeFile(file, JSON.stringify([entry]), { mode: 0o600 })
    const signal = new AbortController()
    try {
      await loadWorkflowCatalog(home, signal.signal)
      return recoveryChoices("s").get("id")
    } finally {
      signal.abort()
    }
  }
  try {
    const coordinated = { ...profile, coordinationDirectory: ".p" }
    const legacy = await load(coordinated)
    const strict = await load({ ...coordinated, guardedWrites: true })
    expect(strict).toBeDefined()
    expect(strict).not.toBe(legacy)
    await expect(load({ ...profile, guardedWrites: true })).rejects.toThrow()
    const bound = { ...coordinated, guardedWrites: true, providerBinding: "a".repeat(64) }
    const boundPin = await load(bound)
    expect(boundPin).toBeDefined()
    expect(boundPin).not.toBe(strict)
    expect(await load({ ...bound, providerBinding: "b".repeat(64) })).not.toBe(boundPin)
    await expect(load({ ...bound, guardedWrites: false })).rejects.toThrow()
    await expect(load({ ...bound, propose: false })).rejects.toThrow()
    await expect(load({ ...bound, coordinationDirectory: undefined })).rejects.toThrow()
    await expect(load({ ...bound, providerBinding: "A".repeat(64) })).rejects.toThrow()
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

const privateBinding = { key: "private value" }
const wrapper = JSON.stringify({ pluginId: "external", binding: privateBinding }) + "\n"
const review = async ({ reviewId }: { reviewId: string }) => ({ reviewId, approved: false })

async function withProviderBinding(content: string, check: (file: string) => Promise<void>) {
  const home = await mkdtemp(path.join(os.tmpdir(), "catalog-"))
  const signal = new AbortController()
  try {
    const providerBinding = createHash("sha256").update(content).digest("hex")
    const entry = { ...profile, coordinationDirectory: ".p", guardedWrites: true, providerBinding }
    await writeFile(path.join(home, "workflow-workspaces.json"), JSON.stringify([entry]), {
      mode: 0o600,
    })
    await loadWorkflowCatalog(home, signal.signal, review)
    expect(workflowChoices()).toEqual([
      { id: "id", providerId: "external", label: "Demo", propose: true },
    ])
    const directory = path.join(home, "workflow-bindings")
    await mkdir(directory, { mode: 0o700 })
    const file = path.join(directory, providerBinding + ".json")
    await writeFile(file, content, { mode: 0o600 })
    await check(file)
  } finally {
    signal.abort()
    await rm(home, { recursive: true, force: true })
    jest.mocked(connectWorkflowWorkspace).mockReset()
  }
}

it("reads the selected private binding only at open and supplies it to the guarded provider", async () => {
  await withProviderBinding(wrapper, async () => {
    jest.mocked(connectWorkflowWorkspace).mockResolvedValueOnce({
      workflowId: "w",
      proposalKey: "k",
      close: jest.fn(),
      check: jest.fn(),
      read: jest.fn(),
      review: undefined,
      version: undefined,
      recovery: undefined,
      generation: 1,
    })
    await expect(
      selectWorkflowWorkspace("id", { sessionId: "squad", squadId: "team" })
    ).rejects.toThrow("Workflow profile unavailable")
    expect(connectWorkflowWorkspace).not.toHaveBeenCalled()
    await selectWorkflowWorkspace("id", { sessionId: "guarded" })
    expect(connectWorkflowWorkspace).toHaveBeenCalledWith(
      "external",
      expect.objectContaining({
        guardedWrites: true,
        propose: true,
        review,
        recovery: expect.objectContaining({ directory: ".p" }),
        options: { binding: privateBinding },
      })
    )
  })
})

it.each([
  ["provider mismatch", JSON.stringify({ pluginId: "other", binding: privateBinding })],
  ["missing provider", JSON.stringify({ binding: privateBinding })],
  ["invalid object", JSON.stringify({ pluginId: "external", binding: [] })],
  ["extra fields", JSON.stringify({ pluginId: "external", binding: privateBinding, hidden: true })],
  ["malformed", 'secret "value"'],
  ["oversized", wrapper + " ".repeat(16384)],
])("rejects %s without revealing file contents", async (sessionId, content) => {
  await withProviderBinding(content, async () => {
    await expect(selectWorkflowWorkspace("id", { sessionId })).rejects.toThrow(
      /^Workflow provider binding unavailable$/
    )
    expect(connectWorkflowWorkspace).not.toHaveBeenCalled()
  })
})

it("refuses unsafe directories, aliases and altered or missing files before connecting", async () => {
  await withProviderBinding(wrapper, async (file) => {
    const directory = path.dirname(file)
    const refuse = async (sessionId: string) => {
      await expect(selectWorkflowWorkspace("id", { sessionId })).rejects.toThrow(
        /^Workflow provider binding unavailable$/
      )
    }
    await chmod(directory, 0o755)
    await refuse("public directory")
    await chmod(directory, 0o700)
    await rename(directory, directory + "-real")
    await symlink(directory + "-real", directory)
    await refuse("symlink directory")
    await rm(directory)
    await rename(directory + "-real", directory)
    await chmod(file, 0o644)
    await refuse("public file")
    await chmod(file, 0o600)
    await link(file, file + "-alias")
    await refuse("hardlink")
    await rm(file + "-alias")
    await rename(file, file + "-real")
    await symlink(file + "-real", file)
    await refuse("symlink file")
    await rm(file)
    await refuse("missing file")
    await writeFile(file, wrapper.trim(), { mode: 0o600 })
    await refuse("digest mismatch")
    expect(connectWorkflowWorkspace).not.toHaveBeenCalled()
  })
})

it("refuses private bindings on Windows even when profile loading is available", async () => {
  await withProviderBinding(wrapper, async () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!
    Object.defineProperty(process, "platform", { ...platform, value: "win32" })
    try {
      await expect(selectWorkflowWorkspace("id", { sessionId: "windows" })).rejects.toThrow(
        /^Workflow provider binding unavailable$/
      )
      expect(connectWorkflowWorkspace).not.toHaveBeenCalled()
    } finally {
      Object.defineProperty(process, "platform", platform)
    }
  })
})

it("confines desktop choices to the confirmed provider and rejects mismatched pins", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "catalog-"))
  const signal = new AbortController()
  const env = jest.replaceProperty(process, "env", {
    ...process.env,
    COGNIA_WORKFLOW_PLUGIN_DIR: "/installed",
    COGNIA_WORKFLOW_PROVIDER: "external",
    COGNIA_WORKFLOW_PACKAGE_SHA256: "1".repeat(64),
  })
  try {
    await writeFile(
      path.join(home, "workflow-workspaces.json"),
      JSON.stringify([
        profile,
        { ...profile, id: "pinned", desktopPackageSha256: "1".repeat(64) },
        { ...profile, id: "wrong-package", desktopPackageSha256: "2".repeat(64) },
        { ...profile, id: "wrong-provider", pluginId: "other" },
      ]),
      { mode: 0o600 }
    )
    await loadWorkflowCatalog(home, signal.signal)
    expect(workflowChoices().map((c) => c.id)).toEqual(["id", "pinned"])
  } finally {
    signal.abort()
    env.restore()
    await rm(home, { recursive: true, force: true })
  }
})
