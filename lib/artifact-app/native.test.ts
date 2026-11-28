jest.mock("@tauri-apps/api/core", () => ({ invoke: jest.fn() }))
jest.mock("@/lib/platform/detect", () => ({ isTauri: jest.fn(() => false) }))
import { invoke } from "@tauri-apps/api/core"
import { isTauri } from "@/lib/platform/detect"
import { absentArtifactAppNative, desktopArtifactAppNative, hostArtifactAppNative } from "./native"

const invokeMock = invoke as jest.Mock

beforeEach(() => invokeMock.mockReset().mockResolvedValue(undefined))

describe("desktopArtifactAppNative", () => {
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
