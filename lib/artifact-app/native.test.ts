jest.mock("@tauri-apps/api/core", () => ({ invoke: jest.fn() }))
jest.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: jest.fn() }))
jest.mock("@/lib/platform/detect", () => ({ isTauri: jest.fn(() => false) }))
jest.mock("@/lib/tauri/command-descriptors", () => ({ isLocalOnlyCommand: jest.fn(() => true) }))
import { isLocalOnlyCommand } from "@/lib/tauri/command-descriptors"
import { invoke } from "@tauri-apps/api/core"
import { getCurrentWindow } from "@tauri-apps/api/window"
import { isTauri } from "@/lib/platform/detect"
import { absentArtifactAppNative, desktopArtifactAppNative, hostArtifactAppNative } from "./native"

const invokeMock = invoke as jest.Mock
const windowMock = getCurrentWindow as jest.Mock

beforeEach(() => {
  jest.mocked(isLocalOnlyCommand).mockReturnValue(true)
  invokeMock.mockReset().mockResolvedValue(undefined)
  windowMock.mockReset().mockReturnValue({ label: "main" })
})

/** How tauri 2.12 rejects a command this build does not register (`command-error.ts`). */
const unregistered = {
  "a handler miss": (command: string) => `Command ${command} not found`,
  "a debug build's ACL refusal": (command: string) => `${command} not allowed. Command not found`,
  "a release build's ACL refusal": (command: string) => `Command ${command} not allowed by ACL`,
}
const rejectAsUnregistered = (shape: (command: string) => string) =>
  invokeMock.mockImplementation((command: string) => Promise.reject(shape(command)))

describe("desktopArtifactAppNative", () => {
  it("refuses entry creation before IPC on a build missing a required desktop command", async () => {
    jest.mocked(isLocalOnlyCommand).mockReturnValueOnce(false)
    await expect(
      desktopArtifactAppNative.createEntry({
        installId: "i1",
        displayName: "Todos",
        iconPng: new Uint8Array([1]),
        operationGeneration: 3,
      })
    ).rejects.toThrow("artifact_app_unavailable")
    expect(invokeMock).not.toHaveBeenCalled()
  })

  it("sends the icon as base64 with the generation", async () => {
    await desktopArtifactAppNative.createEntry({
      installId: "i1",
      displayName: "Todos",
      iconPng: new Uint8Array([137, 80, 78, 71]),
      operationGeneration: 3,
    })
    expect(invokeMock).toHaveBeenCalledWith("artifact_app_entry_create", {
      request: {
        installId: "i1",
        displayName: "Todos",
        iconPngBase64: "iVBORw==",
        operationGeneration: 3,
      },
    })
  })

  it("encodes an icon larger than one chunk", async () => {
    const bytes = new Uint8Array(0x8000 * 2 + 5).map((_, i) => i % 256)
    await desktopArtifactAppNative.createEntry({
      installId: "i1",
      displayName: "T",
      iconPng: bytes,
      operationGeneration: 1,
    })
    const sent = invokeMock.mock.calls[0][1].request.iconPngBase64 as string
    expect(Buffer.from(sent, "base64")).toEqual(Buffer.from(bytes))
  })

  it("removes, reports and closes through their commands", async () => {
    await desktopArtifactAppNative.removeEntry("i1", 4)
    invokeMock.mockResolvedValueOnce({ known: true, present: false, launchable: false })
    await expect(desktopArtifactAppNative.entryStatus("i1")).resolves.toEqual({
      known: true,
      present: false,
      launchable: false,
    })
    await desktopArtifactAppNative.closeWindow("i1")
    expect(invokeMock.mock.calls.map((call) => call[0])).toEqual([
      "artifact_app_entry_remove",
      "artifact_app_entry_status",
      "artifact_app_window_close",
    ])
    expect(invokeMock.mock.calls[0][1]).toEqual({
      request: { installId: "i1", operationGeneration: 4 },
    })
  })
})

// Rule 7: no build registers the native commands yet (`flag.ts`). Cleaning up
// must still work there, so an Install a dev build left half-made stays
// removable; making an entry must not pretend to.
describe("desktopArtifactAppNative on a build without the native side", () => {
  it.each(Object.entries(unregistered))(
    "removes, closes and reports nothing after %s",
    async (_name, shape) => {
      jest.mocked(isLocalOnlyCommand).mockReturnValue(false)
      rejectAsUnregistered(shape)
      await expect(desktopArtifactAppNative.removeEntry("i1", 2)).resolves.toBeUndefined()
      await expect(desktopArtifactAppNative.closeWindow("i1")).resolves.toBeUndefined()
      await expect(desktopArtifactAppNative.entryStatus("i1")).resolves.toEqual({
        known: false,
        present: false,
        launchable: false,
      })
      expect(invokeMock.mock.calls.map((call) => call[0])).toEqual([
        "artifact_app_entry_remove",
        "artifact_app_window_close",
        "artifact_app_entry_status",
      ])
    }
  )

  it.each(Object.entries(unregistered))(
    "still fails to create an entry after %s",
    async (_n, shape) => {
      rejectAsUnregistered(shape)
      await expect(
        desktopArtifactAppNative.createEntry({
          installId: "i1",
          displayName: "T",
          iconPng: new Uint8Array([1]),
          operationGeneration: 1,
        })
      ).rejects.toBe(shape("artifact_app_entry_create"))
    }
  )

  it("propagates the release ACL refusal outside the main window", async () => {
    // A least-privilege window gets this text for a registered command it is
    // not granted, which is a missing grant to surface, not a missing command.
    windowMock.mockReturnValue({ label: "artifact-app-i1" })
    rejectAsUnregistered(unregistered["a release build's ACL refusal"])
    await expect(desktopArtifactAppNative.closeWindow("i1")).rejects.toBe(
      "Command artifact_app_window_close not allowed by ACL"
    )
  })

  it("propagates every other rejection", async () => {
    invokeMock.mockRejectedValue("entry is locked by another process")
    await expect(desktopArtifactAppNative.removeEntry("i1", 2)).rejects.toBe(
      "entry is locked by another process"
    )
    await expect(desktopArtifactAppNative.closeWindow("i1")).rejects.toBe(
      "entry is locked by another process"
    )
    await expect(desktopArtifactAppNative.entryStatus("i1")).rejects.toBe(
      "entry is locked by another process"
    )
    // Another command's miss is not this command's.
    invokeMock.mockRejectedValue("Command artifact_app_entry_create not found")
    await expect(desktopArtifactAppNative.removeEntry("i1", 2)).rejects.toBe(
      "Command artifact_app_entry_create not found"
    )
  })
})

describe("off the desktop", () => {
  it("creates nothing and removes trivially", async () => {
    await expect(
      absentArtifactAppNative.createEntry({
        installId: "i1",
        displayName: "T",
        iconPng: new Uint8Array(),
        operationGeneration: 1,
      })
    ).rejects.toThrow()
    await expect(absentArtifactAppNative.removeEntry("i1", 1)).resolves.toBeUndefined()
    await expect(absentArtifactAppNative.entryStatus("i1")).resolves.toEqual({
      known: false,
      present: false,
      launchable: false,
    })
    expect(invokeMock).not.toHaveBeenCalled()
  })

  it("picks the side for the shell it runs in", () => {
    expect(hostArtifactAppNative()).toBe(absentArtifactAppNative)
    ;(isTauri as jest.Mock).mockReturnValueOnce(true)
    expect(hostArtifactAppNative()).toBe(desktopArtifactAppNative)
  })
})
