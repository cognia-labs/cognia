---
"cognia-next": minor
---

Implement the six product feature gaps (PG1–PG6) identified in the voice/TTS audit within Cognia's existing architecture:

- **PG1 (Mid-call mixed input)**: Type text, attach images with on-device OCR via the `ocr` capability port, and quote recent owner-visible messages from the bound chat session during an active Live Voice call without hanging up, while respecting voice-only providers like Doubao.
- **PG2 (Durable idempotent voice delegation)**: Hand off spoken or typed tasks to the bound chat assistant via Cognia's canonical `ExecutionRun` (`kind: "delegation"`, `acceptDelegation`) and the pane composer's submit pipeline, with deterministic call-scoped idempotency keys, built-in `delegate_to_assistant` voice tool binding, live Run ID/status tracking, survival after hang-up, and explicit task cancellation separate from ending the call.
- **PG3 (Adaptive turn control & push-to-talk)**: Add hands-free VAD vs hold-to-talk (`turnDetection: null` + Space/pointer commit), immediate/smart-confirm/off interruption modes with Chinese/English backchannel classification and auto-resume on false interruptions, and one-tap recovery for accidentally interrupted assistant replies.
- **PG4 (Call transparency, usage & audible latency)**: Display active provider/model, region/audio route destination, tool availability (including conversation-only disclosure), and provider fallback reasons; meter real-time token/duration usage into Cognia's shared `session-usage` ledger (`surface: "tts"`); and track both transport and audible first-audio latency.
- **PG5 (Cross-platform & mobile audio lifecycle)**: Bridge `@capacitor/app` `appStateChange`/`pause`/`resume` (with `visibilitychange` fallback), OS track `mute`/`unmute`, and `devicechange` Bluetooth/headset route monitoring into explicit paused/interrupted/route-changed Live Voice states with one-tap Resume and automatic default-device rebind on headset loss.
- **PG6 (IM voice note fallback transcription)**: Transcribe untexted inbound IM voice notes through Cognia's `transcription.create` operation plane with local SILK-to-WAV transcoding, strict `mediaModelPolicy` enforcement (never sending raw audio to cloud providers under `local_extract_only`), downstream PII re-gating via `applyMediaModelGate`, connector usage metering, and opt-in encrypted voice-byte caching in `enrichInboundMedia`.
