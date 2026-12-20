---
"cognia-next": minor
---

Add native SystemOne (`gemini-decision-2`) support across Cognia's System-1 decision provider (`systemone` preset with exact endpoint URL, Bearer auth, session header, `google.confidence` extraction, and HTTP 200 `-4003` schema-error surfacing), the local Rust API gateway (`POST /v1/systemone`, `TicketOperation::Decisions`, `systemone` upstream probe, and deduplicated semantic header forwarding in chat and `count_tokens`), and `/v1/models` discovery (`supported_endpoints`, `is_stream`, `multimodal`, and filtering decision-only models from chat pickers).
