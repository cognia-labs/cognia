import { defineHostModule } from "@/lib/modules/define"

// Speech (ADR-0075): reading aloud (TTS), voice input settings and live voice
// sessions. The M3 pilot for capability ports (ADR-0250 §14): it provides the
// `speech` port (`types/modules/ports/speech.ts`), and the chat, the pet, the
// selection toolbar and the connectors ask for the port instead of importing
// `lib/tts/` or `lib/voice/`.
export default defineHostModule({
  id: "speech",
  kind: "module",
  stage: "stable",
  acceptance: { realSmoke: "pending" },
  // The read-aloud engine binding and live voice, their React glue, the
  // settings section, the live voice call the shell holds, and live voice's
  // native bridge, and the provider keys with their keyring. The
  // phone's speech page is the Me tab's, which edits the same settings.
  owns: [
    "components/chat/composer/live-voice-dialog",
    "components/chat/composer/live-voice/",
    "components/settings/speech-section",
    "components/settings/speech/",
    "components/tts/",
    "hooks/media/",
    "hooks/voice/",
    "lib/tauri/voice-live.ts",
    "lib/tts/",
    "lib/voice/",
  ],
  // The settings section's drafts and the settings view are the settings
  // store's. (Live voice tool approvals wait in the kernel's HITL registry.)
  // A call hands work over as board tasks, which run where the workspace puts
  // threads, and shows them with what they ask for (ADR-0290). Work on the
  // desktop gets a window the person picks.
  dependsOn: [
    "agent",
    "agent-runs",
    "agent-tasks",
    "ai",
    "automation",
    "git",
    "project-coordinator",
    "settings-store",
  ],
  // Mid-call mixed image attachments optionally run on-device OCR via the `ocr` port (PG1).
  requires: ["ocr?"],
  // The live voice call the shell mounts and the button a composer asks for it
  // with, what the character editor tries a voice with, and the speech
  // preferences and provider keys others read.
  api: [
    "components/chat/composer/live-voice-dialog.tsx",
    "components/chat/composer/live-voice/live-voice-button.tsx",
    "lib/voice/live/call-request.ts",
    // The pet card asks the main window for its window picker.
    "lib/voice/live/desktop-choice.ts",
    "components/settings/speech/dictation-settings.tsx",
    "components/settings/speech/microphone-selector.tsx",
    "components/settings/speech/test-tts-button.tsx",
    "lib/speech/provider-keys.ts",
    "lib/speech/settings.ts",
    // The pet card records in its own window for the main window's engine, and
    // holds voice calls there: the microphone and the controller in the card,
    // the settings, tools and transcripts in the main window.
    "components/chat/composer/live-voice/hold-to-talk-button.tsx",
    "components/chat/composer/live-voice/messages.ts",
    "hooks/voice/use-live-voice.ts",
    "lib/voice/live/availability.ts",
    "lib/voice/live/call-client.ts",
    "lib/voice/live/call-host.ts",
    "lib/voice/live/call.ts",
    "lib/voice/live/capture.ts",
    "lib/voice/live/controller.ts",
    "lib/voice/live/reducer.ts",
    "lib/voice/live/turn-control.ts",
  ],
  provides: [{ port: "speech", load: () => import("./port") }],
  // Every read-aloud, voice input and live voice preference: the Speech
  // section resets and reviews them, and only `lib/speech/settings.ts` writes
  // them.
  settings: {
    keys: [
      "sttLanguage",
      "dictation",
      "selectedMicId",
      "ttsProvider",
      "systemVoice",
      "openaiVoice",
      "openaiModel",
      "openaiSpeed",
      "openaiInstructions",
      "openaiResponseFormat",
      "localOpenaiBaseUrl",
      "localOpenaiModel",
      "localOpenaiVoice",
      "localOpenaiSpeed",
      "localOpenaiResponseFormat",
      "localOpenaiTimeoutMs",
      "geminiVoice",
      "geminiModel",
      "edgeVoice",
      "edgeRate",
      "edgePitch",
      "elevenlabsVoice",
      "elevenlabsModel",
      "elevenlabsStability",
      "elevenlabsSimilarityBoost",
      "lmntVoice",
      "lmntSpeed",
      "humeVoice",
      "cartesiaVoice",
      "cartesiaModel",
      "cartesiaLanguage",
      "cartesiaSpeed",
      "cartesiaEmotion",
      "deepgramVoice",
      "xiaomiVoice",
      "xiaomiModel",
      "xiaomiStyle",
      "xiaomiDialect",
      "mistralVoiceId",
      "mistralModel",
      "mistralResponseFormat",
      "realtimeVoice",
      "realtimeModel",
      "realtimeInstructions",
      "liveVoice",
      "ttsEnabled",
      "ttsRate",
      "ttsPitch",
      "ttsVolume",
      "ttsAutoPlay",
      "ttsCacheEnabled",
      "ttsStreamingEnabled",
      "ttsFallbackEnabled",
      "ttsCustomSSMLEnabled",
      "ttsCustomSSML",
      "ttsPronunciationDictionary",
    ],
  },
})
