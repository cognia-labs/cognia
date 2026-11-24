---
"cognia-next": patch
---

Workflow drafts and sends to a Telegram or Matrix chat the host has not received a message from yet now reach that chat and its topic, and use the conversation's stored delivery target when one exists. A Telegram send with no chat is refused as invalid instead of being sent with an empty chat id.
