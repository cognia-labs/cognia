---
"cognia-next": patch
---

Fix media resources and agent support audit issues (A01-A09, F01-F03, F05):

- Preserve binary image/audio/video base64 and data URLs during Context Workbench PII redaction while still redacting text, filenames, and text-like documents (A01).
- Honor video trim ranges with audio-only extraction (local ffmpeg WAV export and browser Web Audio slicing), isolate derived caches across re-trims, keep prior processor provenance when a run produces no new segments, and meter description usage under the actual returned model (A02, A08).
- Align attachment delivery cards with Squad, external-agent, and late-delegated routes, deduplicate queued storyboard fallbacks by stable attachment identity, keep Workflow node references aligned past attachments, report skipped/failed attachments in CLI `run`, warn on sampled video for visionless built-in models, and preserve distinct duplicate-filename omission counts (A03, F03).
- Settle failed video downloads cleanly out of `downloading` across all carriers while enforcing `maxResultBytes`, guard async video materialization with database scope/epoch and claim-lease tokens, and unify run-level personal visibility checks across explicit media, video job, and attachment tool reads (A04, A05, A06).
- Queue shared-room follow-ups carrying attachments by full message id instead of dropping media into text-only live steer (A09).
- Project ACP assistant media (`content_block_delta`) and accept media-only replies across chat, `BaseProtocolAdapter.execute`, and Host/headless capture; map live/resumed Codex `imageGeneration` and `imageView` items plus rollout `mcpContent`; project rich MCP tool results on external agents and disambiguate CLI multi-image placeholders (F01, F02, A08).
- Normalize inline audio/video `data:` URLs into content-addressed `cognia-media:` storage so external audio artifacts survive Thread Handoff without canonical loss, and stop A2A cancellation/failure from marking incomplete buffered artifacts complete (F05, A07).
