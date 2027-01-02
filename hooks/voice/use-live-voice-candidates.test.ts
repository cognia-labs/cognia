/**
 * @jest-environment jsdom
 */
import { renderHook } from "@testing-library/react"
import { useLiveVoiceCandidates } from "./use-live-voice-candidates"

let settings: { liveVoice?: object } | undefined
jest.mock("@/lib/speech/settings", () => ({
  useSpeechSettingsView: (select: (view: typeof settings) => unknown) => select(settings),
}))
let keys: Record<string, string> | null
const ensureKeys = jest.fn()
jest.mock("@/lib/speech/provider-keys", () => ({
  useSpeechProviderKeys: (select: (current: typeof keys) => unknown) => select(keys),
  ensureSpeechProviderKeys: () => ensureKeys(),
}))

const LIVE = {
  enabled: true,
  region: "global",
  fallbackEnabled: true,
  maxCandidates: 3,
  deployments: [
    { id: "d1", provider: "openai", region: "global", enabled: true },
    { id: "d2", provider: "xai", region: "global", enabled: true },
  ],
}

beforeEach(() => {
  settings = { liveVoice: LIVE }
  keys = { openai: "k1", xai: "k2" }
})

const look = () => renderHook(() => useLiveVoiceCandidates()).result.current

it("lists who a call can be made with, and tells of the first", () => {
  const { enabled, candidates, unavailable, planned } = look()
  expect(ensureKeys).toHaveBeenCalled()
  expect(enabled).toBe(true)
  expect(candidates.map(({ deployment }) => deployment.id)).toEqual(["d1", "d2"])
  expect(unavailable).toBeNull()
  expect(planned).toMatchObject({ provider: "openai", region: "global", preCall: true })
})

it("tells what the model that is set can do", () => {
  const [openai] = LIVE.deployments
  settings = { liveVoice: { ...LIVE, deployments: [{ ...openai, model: "gpt-realtime-2.1" }] } }
  expect(look().planned).toMatchObject({ supportsTools: true, continuous: false })
})

it("leaves out a provider without a key", () => {
  keys = { xai: "k2" }
  expect(look().planned).toMatchObject({ provider: "xai" })
})

it("says what is missing where there is nobody", () => {
  keys = null
  expect(look()).toMatchObject({
    candidates: [],
    planned: null,
    unavailable: "missing-credential",
  })
})

it("explains nothing while live voice is switched off", () => {
  settings = undefined
  expect(look()).toMatchObject({ enabled: false, candidates: [], unavailable: null })
})
