# cognia-meetings

Standalone dynamically-loadable Cognia plugin for governed meeting participation, transcript analysis, scheduling, and private summaries:

- **Feishu / Lark AI Participant-Bot (Supervised Text Attendance)**:
  - Explicit `principalKind: "bot"` (`client-credentials`) binding via `auth.feishu` (`requiresServices`), never borrowing personal user OAuth tokens.
  - Complete state separation (`attendance`, `capture`, `artifact`), single-transaction `generation` CAS on page commits, 50 MiB raw payload cap with live capacity meter, explicit `+30m` deadline extension, and gated Feishu in-meeting text + VC quick reactions (`VC_SoundsClear`, `VC_LooksGood`, `VC_NoSound`, `VC_CanNotSee`, `THUMBSUP`, `LOVE`).
  - Quarantine & operator recovery (`join_unknown` / `leave_unconfirmed` / `needs_operator`) with co-present `user_active` lookup, verified manual `meeting_id` leave retry, and explicit host-removal confirmation.
- **Multi-Platform Personal Entry**:
  - Strict official URL / deep-link validation across Feishu/Lark, Zoom, Tencent Meeting, Microsoft Teams, and Google Meet via `ctx.ui.openExternalUrl` + `manifest.allowedExternalSchemes` (stripping password/token query parameters before persistence).
  - Separates `opened` / `guided` / `user-confirmed` from `provider-confirmed`.
- **External Transcript Import (`artifact-import`)**:
  - Import WebVTT (`.vtt`), SubRip (`.srt`), timestamped, or plain speaker transcripts (including Chinese `：` syntax) from any meeting platform into encrypted local storage for speaker analytics, bookmarking, search, and AI summarization.
- **Speaker Analytics, Bookmarks, Private Notes & 4 AI Summary Lenses**:
  - Collapsible per-speaker talk-share breakdown (`Avatar` + `Progress` + click-to-filter), starred key-moment bookmarks, encrypted per-session private agenda/notes, and 4 tool-free PII-gated AI lenses (**Summary**, **Action Items**, **Decisions & Risks**, **Private Follow-up Draft**) with clickable `[seg_...]` source citations.
- **Export & Upcoming Schedule**:
  - Save full Markdown meeting dossiers directly into Cognia Workspace Artifacts (`ctx.artifact`) or download as `.md`; track upcoming meetings with 5-minute reminders and 10-minute late-expiry protection.
  - 7 Agent tools + `/meeting` slash command + Command Palette / Tray quick action.

## Meeting event delivery

Bot attendance changes and private artifact notifications are queued with their
local transaction. Each meeting publishes in order with a stable delivery ID.
Only status or artifact metadata enters the queue. Failed deliveries retry on
startup and during minute-by-minute maintenance when due, with exponential
backoff from one minute to 30 minutes. A retry checks the original account and
connection revision and never dispatches another join or leave. Deleting a
meeting removes its pending notifications. Retention also removes pending
notifications for expired artifacts.

## Dynamic Loading

Build the standalone archive in `cognia-plugins`:

```bash
pnpm build cognia-meetings
```

Install the generated `packages-out/cognia-meetings-1.0.0.zip` directly via Cognia's plugin installer without modifying `cognia-next` core modules or database schema.
