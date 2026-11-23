---
"cognia-next": patch
---

Fix third-round built-in prompt audit defects: Eval experiments now go stale only for prompt overrides that apply to the run (the active workspace, the agent's variant base, team tasks), the visual-output frame drops pre-Mermaid-toggle overrides, Room and IM room members read the conversation as a delimited record in their turn instead of the system prompt, and the git commit/explain/review assistants, the SCM review agent and the twin roster withhold text that still carries sensitive data after redaction.
