jest.mock("@/lib/db/sessions", () => ({ getSession: jest.fn() }))
jest.mock("@/lib/db/characters", () => ({ resolveCharacterById: jest.fn() }))
jest.mock("@/lib/chat/conversation-channel", () => ({ conversationChannelFor: jest.fn() }))

import { getSession } from "@/lib/db/sessions"
import { resolveCharacterById } from "@/lib/db/characters"
import { conversationChannelFor } from "@/lib/chat/conversation-channel"
import { allowsOcrToolCall, isOcrToolAllowed, restrictToDesktopWindow } from "./ocr-tool-gate"
import type { Character } from "@cognia/agent-config-types"

const char = (enableOcr?: boolean) => ({ enableOcr }) as Pick<Character, "enableOcr">

describe("isOcrToolAllowed", () => {
  it("allows by default (no character, non-IM)", () => {
    expect(isOcrToolAllowed({})).toBe(true)
  })

  it("allows a browser chat with enableOcr undefined or true", () => {
    expect(isOcrToolAllowed({ character: char(undefined) })).toBe(true)
    expect(isOcrToolAllowed({ character: char(true) })).toBe(true)
  })

  it("denies when the character explicitly sets enableOcr=false", () => {
    expect(isOcrToolAllowed({ character: char(false) })).toBe(false)
    // …even in an IM conversation that opted in.
    expect(
      isOcrToolAllowed({ character: char(false), imSession: true, allowOcrOverride: true })
    ).toBe(false)
  })

  it("allows IM sessions by default (allowOcr undefined)", () => {
    expect(isOcrToolAllowed({ imSession: true })).toBe(true)
    expect(isOcrToolAllowed({ imSession: true, allowOcrOverride: undefined })).toBe(true)
  })

  it("denies an IM session only when allowOcr is explicitly false", () => {
    expect(isOcrToolAllowed({ imSession: true, allowOcrOverride: false })).toBe(false)
  })

  it("ignores allowOcr=false for non-IM sessions", () => {
    expect(isOcrToolAllowed({ imSession: false, allowOcrOverride: false })).toBe(true)
  })
})

describe("live OCR tool authorization", () => {
  it("checks Bot-owned IM authority even without a platform binding", async () => {
    const binding = { adapterId: "bot", platform: "telegram", conversationKey: "telegram:bot:chat" }
    const hostCapabilities = jest.fn(async () => ({ ocr: true, computer_use: false }))
    jest.mocked(getSession).mockResolvedValueOnce({ imAuthorityBinding: binding } as never)
    jest.mocked(getSession).mockResolvedValueOnce({ imAuthorityBinding: binding } as never)
    jest.mocked(conversationChannelFor).mockResolvedValue({ hostCapabilities } as never)
    await expect(
      allowsOcrToolCall("cognia-ocr", "ocr.extract", { source: { kind: "screen" } }, "s1")
    ).resolves.toBe(false)
    await expect(
      allowsOcrToolCall("cognia-ocr", "ocr.extract", { source: { kind: "data_url" } }, "s1")
    ).resolves.toBe(true)
    expect(conversationChannelFor).toHaveBeenCalledWith(binding)
  })

  it("applies a character opt-out to screenshot OCR but not raw screenshots", async () => {
    jest.mocked(getSession).mockResolvedValue({ characterId: "c1" } as never)
    jest.mocked(resolveCharacterById).mockResolvedValue({ enableOcr: false } as never)
    await expect(
      allowsOcrToolCall("cognia-screenshot", "extract_screenshot_ocr", {}, "s1")
    ).resolves.toBe(false)
    await expect(allowsOcrToolCall("cognia-screenshot", "take_screenshot", {}, "s1")).resolves.toBe(
      true
    )
  })
})

describe("work in one window", () => {
  const entry = (pluginId: string, name: string) =>
    ({ pluginId, name, description: "", jsonSchema: { type: "object" } }) as never

  it("keeps the tools bound to a window, and none that see the rest of the screen", () => {
    const left = restrictToDesktopWindow(
      [
        entry("cognia-computer-use", "perform_action"),
        entry("cognia-computer-use", "find_text"),
        entry("cognia-screenshot", "take_screenshot"),
        entry("screen-recorder", "record"),
        entry("files", "read"),
      ],
      (pluginId) => pluginId !== "files"
    ).map((tool) => (tool as { name: string }).name)
    expect(left).toEqual(["perform_action", "find_text", "read"])
  })

  it.each([null, { processId: 1, windowId: 2, appName: "Notes", title: "" }])(
    "captures no screen, whatever arrives, with the window %j",
    async (desktopWindow) => {
      jest.mocked(getSession).mockResolvedValue({ desktopWindow } as never)
      jest.mocked(resolveCharacterById).mockResolvedValue(undefined as never)
      await expect(
        allowsOcrToolCall("cognia-screenshot", "take_screenshot", {}, "s1")
      ).resolves.toBe(false)
      await expect(
        allowsOcrToolCall("cognia-ocr", "ocr.extract", { source: { kind: "screen" } }, "s1")
      ).resolves.toBe(false)
      // Text in a picture it was given is no look at the screen.
      await expect(
        allowsOcrToolCall("cognia-ocr", "ocr.extract", { source: { kind: "data_url" } }, "s1")
      ).resolves.toBe(true)
      // Its own way to read the window's text checks the window itself.
      await expect(allowsOcrToolCall("cognia-computer-use", "find_text", {}, "s1")).resolves.toBe(
        true
      )
    }
  )
})
