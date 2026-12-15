/** @jest-environment jsdom */
import { renderHook } from "@testing-library/react"
import { toast } from "sonner"

import {
  useComposerCameraRecovery,
  type ComposerCameraRecoveryInput,
} from "./use-composer-camera-recovery"
import { getDraft, waitForDraftAttachments } from "@/lib/db/chat-drafts"

type Handler = (result: unknown, isCurrent: () => boolean, receiptId?: string) => Promise<boolean>
const useCameraRecovery = jest.fn((_target: unknown, _handler: Handler) => undefined)
jest.mock("@/hooks/use-camera-recovery", () => ({
  useCameraRecovery: (target: unknown, handler: Handler) => useCameraRecovery(target, handler),
}))
jest.mock("@/lib/db/chat-drafts", () => ({
  getDraft: jest.fn(),
  waitForDraftAttachments: jest.fn(),
}))
jest.mock("sonner", () => ({ toast: { error: jest.fn() } }))
jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
}))

const waitForDraft = jest.mocked(waitForDraftAttachments)
const file = new File(["x"], "photo.jpeg")

function input(extra: Partial<ComposerCameraRecoveryInput> = {}): ComposerCameraRecoveryInput {
  return {
    attachmentToFiles: jest.fn(async () => [file]),
    sessionId: "s1",
    persistDrafts: true,
    draftHydratedFor: "s1",
    acceptFiles: jest.fn(async (files: File[]) => files) as never,
    ...extra,
  }
}

const lastTarget = () => useCameraRecovery.mock.calls.at(-1)?.[0]
const lastHandler = () => useCameraRecovery.mock.calls.at(-1)?.[1] as Handler

beforeEach(() => {
  useCameraRecovery.mockClear()
  jest.mocked(getDraft).mockReset().mockResolvedValue(null)
  waitForDraft.mockReset().mockResolvedValue(true)
  jest.mocked(toast.error).mockClear()
})

it("listens for this conversation only once its draft has hydrated", () => {
  renderHook(() => useComposerCameraRecovery(input()))
  expect(lastTarget()).toEqual({ kind: "chat", id: "s1" })

  renderHook(() => useComposerCameraRecovery(input({ draftHydratedFor: null })))
  expect(lastTarget()).toBeNull()

  renderHook(() =>
    useComposerCameraRecovery(input({ draftHydratedFor: null, persistDrafts: false }))
  )
  expect(lastTarget()).toEqual({ kind: "chat", id: "s1" })
})

it("stages recovered photos through the intake gate", async () => {
  const deps = input()
  renderHook(() => useComposerCameraRecovery(deps))

  await expect(
    lastHandler()({ kind: "photos", photos: [{ uri: "u1", format: "jpeg" }] }, () => true)
  ).resolves.toBe(true)
  expect(deps.attachmentToFiles).toHaveBeenCalledWith(
    { kind: "photos", items: [{ uri: "u1", mime: "image/jpeg" }] },
    expect.objectContaining({ onUnreadable: expect.any(Function) })
  )
  expect(deps.acceptFiles).toHaveBeenCalledWith([file], expect.anything())

  await lastHandler()({ kind: "photo", photo: { uri: "u2", format: "png" } }, () => true)
  expect(deps.attachmentToFiles).toHaveBeenLastCalledWith(
    { kind: "photo", uri: "u2", format: "png", mime: "image/png" },
    expect.anything()
  )
})

it("acknowledges a replay without staging a second copy of a durable photo", async () => {
  const deps = input()
  jest.mocked(getDraft).mockResolvedValue({
    sessionId: "s1",
    text: "",
    updatedAt: 1,
    attachments: [
      { name: file.name, size: 1, mediaType: "image/jpeg", bytes: new Uint8Array([1]) },
    ],
  })
  renderHook(() => useComposerCameraRecovery(deps))
  const result = await lastHandler()(
    { kind: "photo", photo: { uri: "u", format: "jpeg" } },
    () => true,
    "capture-1"
  )
  expect(result).toBe(true)
  expect(deps.attachmentToFiles).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ receiptId: "capture-1" })
  )
  expect(deps.acceptFiles).not.toHaveBeenCalled()
  expect(waitForDraft).not.toHaveBeenCalled()
})

it("acknowledges only once the persisted draft holds the staged photos", async () => {
  let durable!: (value: boolean) => void
  waitForDraft.mockImplementationOnce(() => new Promise<boolean>((resolve) => (durable = resolve)))
  renderHook(() => useComposerCameraRecovery(input()))
  let settled: boolean | undefined
  const delivery = lastHandler()(
    { kind: "photo", photo: { uri: "u", format: "jpeg" } },
    () => true
  ).then((value) => (settled = value))
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(waitForDraft).toHaveBeenCalledWith("s1", ["photo.jpeg"], expect.any(AbortSignal))
  expect(settled).toBeUndefined()
  durable(true)
  await delivery
  expect(settled).toBe(true)
})

it("keeps the receipt when the composer leaves before the draft stored the photos", async () => {
  waitForDraft.mockImplementationOnce(
    (_session, _names, signal) =>
      new Promise<boolean>((resolve) =>
        signal.addEventListener("abort", () => resolve(false), { once: true })
      )
  )
  const { unmount } = renderHook(() => useComposerCameraRecovery(input()))
  const delivery = lastHandler()({ kind: "photo", photo: { uri: "u", format: "jpeg" } }, () => true)
  await new Promise((resolve) => setTimeout(resolve, 0))
  unmount()
  await expect(delivery).resolves.toBe(false)
})

it("acknowledges at staging when drafts do not persist", async () => {
  renderHook(() =>
    useComposerCameraRecovery(input({ persistDrafts: false, draftHydratedFor: null }))
  )
  await expect(
    lastHandler()({ kind: "photo", photo: { uri: "u", format: "jpeg" } }, () => true)
  ).resolves.toBe(true)
  expect(waitForDraft).not.toHaveBeenCalled()
})

it("stages the readable photos of a restored album pick and reports the rest once", async () => {
  const deps = input({
    attachmentToFiles: jest.fn(async (_attachment, options) => {
      options?.onUnreadable?.(1)
      return [file]
    }),
  })
  renderHook(() => useComposerCameraRecovery(deps))
  await expect(
    lastHandler()(
      {
        kind: "photos",
        photos: [
          { uri: "ok", format: "jpeg" },
          { uri: "gone", format: "jpeg" },
        ],
      },
      () => true
    )
  ).resolves.toBe(true)
  expect(toast.error).toHaveBeenCalledWith('photosUnreadable:{"count":1}')
  expect(deps.acceptFiles).toHaveBeenCalledWith([file], expect.anything())
})

it("settles a restored pick with nothing readable instead of retrying it on every mount", async () => {
  const deps = input({
    attachmentToFiles: jest.fn(async (_attachment, options) => {
      options?.onUnreadable?.(2)
      return []
    }),
  })
  renderHook(() => useComposerCameraRecovery(deps))
  await expect(
    lastHandler()(
      {
        kind: "photos",
        photos: [
          { uri: "a", format: "jpeg" },
          { uri: "b", format: "jpeg" },
        ],
      },
      () => true
    )
  ).resolves.toBe(true)
  expect(toast.error).toHaveBeenCalledWith('photosUnreadable:{"count":2}')
  expect(deps.acceptFiles).not.toHaveBeenCalled()
})

it("settles an unreadable single restored photo with one report", async () => {
  const deps = input({
    attachmentToFiles: jest.fn(async () => {
      throw new Error("Failed to read photo (404)")
    }),
  })
  renderHook(() => useComposerCameraRecovery(deps))
  await expect(
    lastHandler()({ kind: "photo", photo: { uri: "gone", format: "jpeg" } }, () => true)
  ).resolves.toBe(true)
  expect(toast.error).toHaveBeenCalledWith('photosUnreadable:{"count":1}')
})

it("drops a recovery that is no longer current", async () => {
  const deps = input()
  renderHook(() => useComposerCameraRecovery(deps))
  await expect(
    lastHandler()({ kind: "photo", photo: { uri: "u", format: "png" } }, () => false)
  ).resolves.toBe(false)
  expect(deps.acceptFiles).not.toHaveBeenCalled()
  expect(toast.error).not.toHaveBeenCalled()
})
