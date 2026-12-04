---
"cognia-next": patch
---

Plugins: "Confirm each call" now holds for the project, artifact, canvas, theme, export, files, skills, AI, vector, media, Node runtime and VS Code language-model tool APIs. A call waits for your answer before it changes anything (deleting a project included), a synchronous change that cannot wait is refused instead of done unasked, and a streamed AI reply asks before its first chunk.
