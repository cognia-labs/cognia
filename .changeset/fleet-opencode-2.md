---
"cognia-next": minor
---

Fleet's OpenCode integration now works with OpenCode 2. The plugin installs where OpenCode 2 loads it on every OS, refuses older OpenCode versions with a reason, and trusts Cognia's local certificate instead of failing to connect. A prompt you send to an OpenCode session from the island is delivered once even when a confirmation gets lost. If Cognia cannot tell whether it arrived, it waits in Settings → Fleet, where you can resend or discard it.
