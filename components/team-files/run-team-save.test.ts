import { Blob as NodeBlob } from "node:buffer"

import { toast } from "sonner"

import { TeamFilesClient } from "@/lib/team-files/client"
import { FakeTeamFilesServer } from "@/lib/team-files/testing/fake-team-files-server"
import { useFilesTransferStore } from "@/stores/files-library/files-transfer-store"
import { SAVE_SOURCE_FAILURE, type SaveToTeamFilesSource } from "@/types/modules/ports/team-files"

import { runTeamSave } from "./run-team-save"

jest.mock("sonner", () => ({
  toast: Object.assign(jest.fn(), {
    loading: jest.fn(() => "toast-1"),
    success: jest.fn(),
    error: jest.fn(),
    dismiss: jest.fn(),
  }),
}))

const ORG = "org_acme00000000000000000"
const WS = "ws_design"

// jsdom's Blob has no `arrayBuffer`; a browser's (and Node's) does.
const blobOf = (text: string) => new NodeBlob([text], { type: "text/plain" }) as unknown as Blob

function setup(read: SaveToTeamFilesSource["read"] = async () => blobOf("hello")) {
  const server = new FakeTeamFilesServer({ orgId: ORG, workspaces: [{ id: WS, name: "Design" }] })
  const client = new TeamFilesClient({ transport: server.personTransport(), orgId: ORG })
  const open = jest.fn()
  const errorMessage = jest.fn((code: string) => `message:${code}`)
  const input = {
    client,
    workspaceId: WS,
    workspaceName: "Design",
    path: "Docs/a.txt",
    source: { name: "a.txt", byteSize: 5, read },
    choice: "new-file" as const,
    t: (key: string, values?: Record<string, string | number>) =>
      `${key}${values ? ` ${JSON.stringify(values)}` : ""}`,
    errorMessage,
    open,
  }
  return { server, input, open, errorMessage }
}

const task = () => useFilesTransferStore.getState().tasks[0]!

beforeEach(() => {
  useFilesTransferStore.getState().reset()
  jest.clearAllMocks()
})

describe("runTeamSave", () => {
  it("saves as a team-upload task and offers to show the folder", async () => {
    const { server, input, open } = setup()
    await expect(runTeamSave(input)).resolves.toBe(true)
    expect(new TextDecoder().decode(server.read(WS, "Docs/a.txt")!)).toBe("hello")
    expect(task()).toMatchObject({ kind: "team-upload", name: "a.txt", status: "completed" })
    expect(toast.loading).toHaveBeenCalledWith(expect.stringContaining("save.saving"))
    const [message, options] = jest.mocked(toast.success).mock.calls[0]!
    expect(message).toContain("save.saved")
    expect(options).toMatchObject({ id: "toast-1", action: { label: "save.open" } })
    ;(options as unknown as { action: { onClick: () => void } }).action.onClick()
    expect(open).toHaveBeenCalled()
  })

  it("says when the save was a new version", async () => {
    const { server, input } = setup()
    server.seed(WS, "Docs/a.txt", new Uint8Array([1]))
    await runTeamSave({ ...input, choice: "new-version" })
    expect(jest.mocked(toast.success).mock.calls[0]![0]).toContain("save.savedVersion")
  })

  it("words a server refusal, fails the task and saves on Retry", async () => {
    const { server, input, errorMessage } = setup()
    server.failNext(1, 403)
    await expect(runTeamSave(input)).resolves.toBe(false)
    expect(errorMessage).toHaveBeenCalledWith("team_files_forbidden")
    expect(task()).toMatchObject({ status: "failed", error: "message:team_files_forbidden" })
    const [message, options] = jest.mocked(toast.error).mock.calls[0]!
    expect(message).toContain("message:team_files_forbidden")

    const taskId = task().id
    ;(options as unknown as { action: { onClick: () => void } }).action.onClick()
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(useFilesTransferStore.getState().tasks).toHaveLength(1)
    expect(task()).toMatchObject({ id: taskId, status: "completed" })
    expect(server.read(WS, "Docs/a.txt")).not.toBeNull()
  })

  it("retries from the transfer center too", async () => {
    const { server, input } = setup()
    server.failNext(1, 503)
    await runTeamSave(input)
    await useFilesTransferStore.getState().retryTask(task().id)
    expect(task().status).toBe("completed")
  })

  it("keeps a source's own wording when the bytes could not be read", async () => {
    const { input, errorMessage } = setup(async () => {
      throw new Error("The device that shares this file is offline.", {
        cause: SAVE_SOURCE_FAILURE,
      })
    })
    await runTeamSave(input)
    expect(errorMessage).not.toHaveBeenCalled()
    expect(task().error).toBe("The device that shares this file is offline.")
  })

  it("ends quietly as cancelled when the task is cancelled", async () => {
    let release: () => void = () => undefined
    const { input } = setup(
      (signal) =>
        new Promise<Blob>((resolve, reject) => {
          signal.addEventListener("abort", () => reject(new DOMException("stop", "AbortError")))
          release = () => resolve(blobOf("late"))
        })
    )
    const running = runTeamSave(input)
    await Promise.resolve()
    useFilesTransferStore.getState().cancelTask(task().id)
    await expect(running).resolves.toBe(false)
    release()
    expect(task().status).toBe("cancelled")
    expect(toast.dismiss).toHaveBeenCalledWith("toast-1")
    expect(toast.error).not.toHaveBeenCalled()
  })
})
