/** @jest-environment jsdom */
import { act, fireEvent, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import type { PetRendererProps } from "@/components/pet/pet-renderer"
import { generateBones } from "@/lib/pet/bones/generate"
import { PetMotionPreview } from "./pet-motion-preview"

const rendered = jest.fn()
jest.mock("@/components/pet/pet-renderer", () => ({
  PetRenderer: (props: PetRendererProps) => {
    rendered(props)
    return <div data-testid="renderer" />
  },
}))
jest.mock("@/hooks/pet/use-active-live2d-model", () => ({
  useLive2dModelRow: () => ({ motionGroups: ["Idle", "TapBody"] }),
}))
jest.mock("dexie-react-hooks", () => ({
  useLiveQuery: () => ({
    manifest: {
      states: { idle: ["rest"], pet: ["touch"] },
      clips: { rest: {}, touch: {}, manual: {} },
      ambient: [],
    },
  }),
}))
jest.mock("@/lib/db/pet-media-packs", () => ({ getPetMediaPackInfo: jest.fn() }))
const look = { bones: generateBones("preview"), selection: { skinId: "svg" as const } }
const renderer = () => rendered.mock.calls.at(-1)?.[0] as PetRendererProps
it("offers the same one-shots as the live model and still exposes the raw groups", () => {
  render(
    <PetMotionPreview
      look={{ ...look, selection: { skinId: "live2d", modelId: "m1" } }}
      reducedMotion
    />
  )
  fireEvent.click(screen.getByRole("button", { name: "Try animations" }))
  const model = {
    semanticStates: true,
    oneShots: true,
    locomotion: false,
    facing: false,
    heldPose: false,
    speaking: false,
    gaze: false,
    pause: true,
    reducedMotion: true,
    lowPower: true,
  }
  act(() => renderer().onCapabilitiesChange?.({ ...model, actions: ["petted"] }))
  expect(screen.queryByRole("button", { name: "Wave" })).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole("button", { name: "Petted" }))
  expect(renderer().oneShot).toBe("petted")
  act(() => renderer().onActionEnd?.())
  act(() => renderer().onCapabilitiesChange?.({ ...model, oneShots: false }))
  expect(screen.queryByRole("button", { name: "Petted" })).not.toBeInTheDocument()
  expect(screen.getByRole("option", { name: "TapBody" })).toBeInTheDocument()
})

it("starts still, plays only by explicit choice and returns to the same state", async () => {
  const user = userEvent.setup()
  render(<PetMotionPreview look={look} reducedMotion />)
  expect(renderer()).toMatchObject({
    reducedMotion: true,
    state: "idle",
    selection: look.selection,
    renderPriority: "configuration",
  })
  await user.click(screen.getByRole("button", { name: "Try animations" }))
  await user.selectOptions(screen.getByRole("combobox", { name: "Preview state" }), "listening")
  expect(renderer()).toMatchObject({ state: "review", activity: "listening", reducedMotion: true })
  await user.click(screen.getByRole("button", { name: "Belly tickle" }))
  expect(renderer()).toMatchObject({ oneShot: "tickle", reducedMotion: false })
  act(() => renderer().onActionEnd?.())
  expect(renderer()).toMatchObject({
    state: "review",
    activity: "listening",
    oneShot: null,
    reducedMotion: true,
  })
  expect(rendered.mock.calls.at(-1)?.[0].selection).toEqual(look.selection)
})

it("shows the actual clip, timing, still frame, compatibility report and hit region", async () => {
  render(
    <PetMotionPreview
      look={{ ...look, selection: { skinId: "media", packId: "mp_a" } }}
      reducedMotion={false}
    />
  )
  fireEvent.click(screen.getByRole("button", { name: "Try animations" }))
  fireEvent.change(screen.getByRole("combobox", { name: "Animation clip" }), {
    target: { value: "manual" },
  })
  expect(renderer().previewClip).toBe("manual")
  act(() =>
    renderer().onPlaybackChange?.({
      clip: "manual",
      durationMs: 740,
      stillFrame: 3,
      substitute: true,
    })
  )
  expect(screen.getByText(/740 ms/)).toBeInTheDocument()
  expect(screen.getByText(/Still frame 4/)).toBeInTheDocument()
  expect(screen.getByText(/Manual only/)).toBeInTheDocument()
  const hit = jest.fn().mockReturnValueOnce(null).mockReturnValue("tail")
  act(() => renderer().onHitTestChange?.(hit))
  const surface = screen.getByRole("button", { name: "Touch the preview" })
  fireEvent.click(surface, { clientX: 40, clientY: 50, detail: 1 })
  expect(renderer().oneShot).toBeNull()
  fireEvent.click(surface, { clientX: 145, clientY: 140, detail: 1 })
  expect(renderer().oneShot).toBe("surprised")
  expect(screen.getByText(/Tail/)).toBeInTheDocument()
})

it("offers installed Live2D groups with no dependency on the overlay queue", () => {
  render(
    <PetMotionPreview
      look={{ ...look, selection: { skinId: "live2d", modelId: "demo" } }}
      reducedMotion={false}
    />
  )
  fireEvent.click(screen.getByRole("button", { name: "Try animations" }))
  fireEvent.change(screen.getByRole("combobox", { name: "Animation clip" }), {
    target: { value: "TapBody" },
  })
  expect(renderer().previewClip).toBe("TapBody")
  act(() => renderer().onActionEnd?.())
  expect(renderer().previewClip).toBeUndefined()
})

it("lets an explicit clip override held or fallen poses and never labels the SVG fallback as a numbered row", () => {
  render(
    <PetMotionPreview
      look={{ ...look, selection: { skinId: "sprite-v2", packId: "luma" } }}
      reducedMotion
    />
  )
  fireEvent.click(screen.getByRole("button", { name: "Try animations" }))
  for (const state of ["held", "falling"]) {
    fireEvent.change(screen.getByRole("combobox", { name: "Preview state" }), {
      target: { value: state },
    })
    fireEvent.change(screen.getByRole("combobox", { name: "Animation clip" }), {
      target: { value: "runLeft" },
    })
    expect(renderer().held).toBe(false)
    expect(renderer().locomotion).toBeUndefined()
    act(() => renderer().onActionEnd?.())
  }
  act(() => renderer().onPlaybackChange?.({ clip: "idle", clipKind: "pose", substitute: true }))
  expect(screen.getByText("Clip · Idle")).toBeInTheDocument()
  act(() => renderer().onPlaybackChange?.({ clip: "idle" }))
  expect(screen.getByText("Clip · idle")).toBeInTheDocument()
  expect(screen.queryByText(/NaN/)).not.toBeInTheDocument()
  act(() => renderer().onPlaybackChange?.({ clip: "8", atlasRow: 8 }))
  expect(screen.getByText(/Atlas row 9/)).toBeInTheDocument()
})
