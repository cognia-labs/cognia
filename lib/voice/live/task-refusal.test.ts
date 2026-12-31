import { VoiceTaskRefusedError } from "./task-refusal"

it("has a reason for the screen and words for the voice", () => {
  const refused = new VoiceTaskRefusedError("no-window", "Ask the user to choose a window.")
  expect(refused).toBeInstanceOf(Error)
  expect(refused).toMatchObject({
    name: "VoiceTaskRefusedError",
    reason: "no-window",
    message: "Ask the user to choose a window.",
  })
})
